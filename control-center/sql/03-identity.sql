-- Install after 01-install.sql and 02-workspace.sql in the api-portal database.
-- No sample rows, passwords, account resets or new operator privileges are created.
SET NOCOUNT ON;
SET XACT_ABORT ON;

IF DB_NAME() <> N'api-portal' OR OBJECT_ID(N'airpc_auth.LoginSession',N'U') IS NULL
   OR OBJECT_ID(N'airpc_workspace.StaffMember',N'U') IS NULL
    THROW 51300, 'Run the login and workspace schema installers on api-portal first.', 1;
IF NOT EXISTS (SELECT 1 FROM sys.database_principals WHERE name=N'api-portal' AND type='E')
    THROW 51301, 'The App Service managed identity must exist in api-portal.', 1;

BEGIN TRY
  BEGIN TRANSACTION;
  DECLARE @lock int;
  EXEC @lock=sys.sp_getapplock @Resource=N'airpc_workspace.install', @LockMode='Exclusive',
                                @LockOwner='Transaction', @LockTimeout=15000;
  IF @lock < 0 THROW 51302, 'Another workspace installation is in progress.', 1;

  IF OBJECT_ID(N'airpc_auth.StaffCredential',N'U') IS NULL
    CREATE TABLE airpc_auth.StaffCredential (
      StaffMemberId bigint NOT NULL PRIMARY KEY,
      CustomerId bigint NOT NULL,
      Username nvarchar(128) COLLATE Latin1_General_100_BIN2 NOT NULL UNIQUE,
      PasswordHash nvarchar(512) COLLATE Latin1_General_100_BIN2 NOT NULL,
      Enabled bit NOT NULL DEFAULT (1),
      AuthVersion uniqueidentifier NOT NULL DEFAULT NEWID(),
      LockedUntilUtc datetime2(7) NULL,
      FOREIGN KEY (CustomerId, StaffMemberId) REFERENCES airpc_workspace.StaffMember(CustomerId, StaffMemberId)
    );
  IF OBJECT_ID(N'airpc_auth.StaffSession',N'U') IS NULL
  BEGIN
    CREATE TABLE airpc_auth.StaffSession (
      TokenHash binary(32) NOT NULL PRIMARY KEY,
      StaffMemberId bigint NOT NULL REFERENCES airpc_auth.StaffCredential(StaffMemberId),
      AuthVersion uniqueidentifier NOT NULL,
      ExpiresUtc datetime2(0) NOT NULL
    );
    CREATE INDEX IX_StaffSession_ExpiresUtc ON airpc_auth.StaffSession(ExpiresUtc);
  END;
  IF OBJECT_ID(N'airpc_auth.StaffFailure',N'U') IS NULL
  BEGIN
    CREATE TABLE airpc_auth.StaffFailure (
      FailureId bigint IDENTITY(1,1) NOT NULL PRIMARY KEY,
      StaffMemberId bigint NOT NULL REFERENCES airpc_auth.StaffCredential(StaffMemberId),
      FailedUtc datetime2(7) NOT NULL
    );
    CREATE INDEX IX_StaffFailure_AccountTime ON airpc_auth.StaffFailure(StaffMemberId, FailedUtc);
  END;

  EXEC(N'CREATE OR ALTER FUNCTION airpc_auth.WorkspaceIdentity(@TokenHash binary(32))
RETURNS TABLE
AS RETURN (
  SELECT a.Username, CAST(''operator'' AS varchar(8)) AS [Role], CAST(NULL AS bigint) AS CustomerId,
         CAST(NULL AS bigint) AS StaffMemberId, s.ExpiresUtc
  FROM airpc_auth.LoginSession s
  JOIN airpc_auth.OperatorAccount a ON s.UserId=a.UserId AND s.AuthVersion=a.AuthVersion
  WHERE s.TokenHash=@TokenHash AND s.ExpiresUtc>SYSUTCDATETIME() AND a.Enabled=1
  UNION ALL
  SELECT a.Username, CAST(''staff'' AS varchar(8)), a.CustomerId, a.StaffMemberId, s.ExpiresUtc
  FROM airpc_auth.StaffSession s
  JOIN airpc_auth.StaffCredential a ON s.StaffMemberId=a.StaffMemberId AND s.AuthVersion=a.AuthVersion
  WHERE s.TokenHash=@TokenHash AND s.ExpiresUtc>SYSUTCDATETIME() AND a.Enabled=1
);');

  EXEC(N'CREATE OR ALTER PROCEDURE airpc_auth.ReadWorkspaceLogin @Username nvarchar(128)
AS
BEGIN
  SET NOCOUNT ON;
  SET @Username=LOWER(TRIM(@Username) COLLATE Latin1_General_100_CI_AS);
  ;WITH Candidates AS (
    SELECT UserId, Username, PasswordHash, AuthVersion, Enabled, LockedUntilUtc, CAST(NULL AS bigint) AS CustomerId
    FROM airpc_auth.OperatorAccount WHERE Username=@Username
    UNION ALL
    SELECT StaffMemberId, Username, PasswordHash, AuthVersion, Enabled, LockedUntilUtc, CustomerId
    FROM airpc_auth.StaffCredential WHERE Username=@Username
  ), Matched AS (
    SELECT *, COUNT(*) OVER () AS Matches FROM Candidates
  )
  SELECT UserId, Username, PasswordHash, AuthVersion, CustomerId, CAST(CASE
      WHEN Enabled=1 AND (LockedUntilUtc IS NULL OR LockedUntilUtc<=SYSUTCDATETIME())
      THEN 1 ELSE 0 END AS bit) AS CanAttempt
  FROM Matched WHERE Matches=1;
END;');

  EXEC(N'CREATE OR ALTER PROCEDURE airpc_auth.ReadWorkspaceSession @TokenHash binary(32)
AS
BEGIN
  SET NOCOUNT ON;
  SELECT Username,[Role],CustomerId,StaffMemberId,ExpiresUtc FROM airpc_auth.WorkspaceIdentity(@TokenHash);
END;');

  EXEC(N'CREATE OR ALTER PROCEDURE airpc_auth.EndWorkspaceSession @TokenHash binary(32)
AS
BEGIN
  SET NOCOUNT ON;
  SET XACT_ABORT ON;
  BEGIN TRANSACTION;
  DELETE FROM airpc_auth.LoginSession WHERE TokenHash=@TokenHash;
  DELETE FROM airpc_auth.StaffSession WHERE TokenHash=@TokenHash;
  COMMIT;
END;');

  EXEC(N'CREATE OR ALTER PROCEDURE airpc_auth.RecordStaffFailure
   @UserId bigint, @ExpectedHash nvarchar(512), @ExpectedVersion uniqueidentifier
AS
BEGIN
  SET NOCOUNT ON;
  SET XACT_ABORT ON;
  BEGIN TRANSACTION;
  DECLARE @enabled bit, @lockedUntil datetime2(7);
  SELECT @enabled=Enabled, @lockedUntil=LockedUntilUtc
  FROM airpc_auth.StaffCredential WITH (UPDLOCK,HOLDLOCK)
  WHERE StaffMemberId=@UserId AND PasswordHash=@ExpectedHash AND AuthVersion=@ExpectedVersion;
  DECLARE @now datetime2(7)=SYSUTCDATETIME();
  IF @enabled=1 AND (@lockedUntil IS NULL OR @lockedUntil<=@now)
  BEGIN
    DELETE FROM airpc_auth.StaffFailure WHERE StaffMemberId=@UserId AND FailedUtc<=DATEADD(MINUTE,-15,@now);
    INSERT airpc_auth.StaffFailure(StaffMemberId,FailedUtc) VALUES(@UserId,@now);
    IF (SELECT COUNT(*) FROM airpc_auth.StaffFailure WHERE StaffMemberId=@UserId)>=5
    BEGIN
      UPDATE airpc_auth.StaffCredential SET LockedUntilUtc=DATEADD(MINUTE,15,@now) WHERE StaffMemberId=@UserId;
      DELETE FROM airpc_auth.StaffFailure WHERE StaffMemberId=@UserId;
    END;
  END;
  COMMIT;
END;');

  EXEC(N'CREATE OR ALTER PROCEDURE airpc_auth.StartStaffSession
   @UserId bigint, @ExpectedHash nvarchar(512), @ExpectedVersion uniqueidentifier, @TokenHash binary(32)
AS
BEGIN
  SET NOCOUNT ON;
  SET XACT_ABORT ON;
  BEGIN TRANSACTION;
  DECLARE @username nvarchar(128), @lockedUntil datetime2(7), @expires datetime2(0);
  SELECT @username=Username,@lockedUntil=LockedUntilUtc
  FROM airpc_auth.StaffCredential WITH (UPDLOCK,HOLDLOCK)
  WHERE StaffMemberId=@UserId AND PasswordHash=@ExpectedHash AND AuthVersion=@ExpectedVersion AND Enabled=1;
  DECLARE @now datetime2(7)=SYSUTCDATETIME();
  IF @username IS NOT NULL AND @TokenHash IS NOT NULL AND (@lockedUntil IS NULL OR @lockedUntil<=@now)
  BEGIN
    SET @expires=DATEADD(HOUR,8,@now);
    DELETE FROM airpc_auth.StaffSession WHERE ExpiresUtc<=@now;
    INSERT airpc_auth.StaffSession(TokenHash,StaffMemberId,AuthVersion,ExpiresUtc)
      VALUES(@TokenHash,@UserId,@ExpectedVersion,@expires);
    DELETE FROM airpc_auth.StaffFailure WHERE StaffMemberId=@UserId;
    IF @lockedUntil IS NOT NULL UPDATE airpc_auth.StaffCredential SET LockedUntilUtc=NULL WHERE StaffMemberId=@UserId;
  END;
  COMMIT;
  SELECT @username AS Username,@expires AS ExpiresUtc WHERE @expires IS NOT NULL;
END;');

  EXEC(N'CREATE OR ALTER PROCEDURE airpc_auth.RequireWorkspaceOperator @TokenHash binary(32)
AS
BEGIN
  SET NOCOUNT ON;
  DECLARE @role varchar(8);
  SELECT @role=[Role] FROM airpc_auth.WorkspaceIdentity(@TokenHash);
  IF @role IS NULL THROW 51101, ''Sign in to continue.'', 1;
  IF @role<>''operator'' THROW 51103, ''Operator access is required.'', 1;
END;');

  EXEC(N'CREATE OR ALTER PROCEDURE airpc_workspace.CreateStaff
  @TokenHash binary(32), @CustomerId bigint, @DisplayName nvarchar(160), @Username nvarchar(128), @PasswordHash nvarchar(512)
AS
BEGIN
  SET NOCOUNT ON;
  SET XACT_ABORT ON;
  BEGIN TRANSACTION;
  EXEC airpc_auth.RequireWorkspaceOperator @TokenHash;
  SET @DisplayName=TRIM(@DisplayName);
  SET @Username=LOWER(TRIM(@Username) COLLATE Latin1_General_100_CI_AS);
  IF NULLIF(@DisplayName,N'''') IS NULL OR NULLIF(@Username,N'''') IS NULL
     OR @Username COLLATE Latin1_General_100_BIN2 LIKE N''%[^a-z0-9._@+-]%''
     OR @PasswordHash IS NULL OR LEN(@PasswordHash)<64 OR @PasswordHash NOT LIKE N''AQ%''
     OR @PasswordHash COLLATE Latin1_General_100_BIN2 LIKE N''%[^a-zA-Z0-9+/=]%''
      THROW 51100,''Supply valid account details.'',1;
  IF NOT EXISTS (SELECT 1 FROM airpc_workspace.Customer WITH (HOLDLOCK) WHERE CustomerId=@CustomerId)
      THROW 51104,''Customer unavailable.'',1;
  IF EXISTS (SELECT 1 FROM airpc_auth.OperatorAccount WITH (UPDLOCK,HOLDLOCK) WHERE Username=@Username)
     OR EXISTS (SELECT 1 FROM airpc_auth.StaffCredential WITH (UPDLOCK,HOLDLOCK) WHERE Username=@Username)
      THROW 51109,''Username is already in use.'',1;
  INSERT airpc_workspace.StaffMember(CustomerId,DisplayName) VALUES (@CustomerId,@DisplayName);
  DECLARE @id bigint=CONVERT(bigint,SCOPE_IDENTITY());
  INSERT airpc_auth.StaffCredential(StaffMemberId,CustomerId,Username,PasswordHash)
    VALUES (@id,@CustomerId,@Username,@PasswordHash);
  COMMIT;
  SELECT @id AS Id;
END;');

  EXEC(N'CREATE OR ALTER PROCEDURE airpc_workspace.SetStaffEnabled
  @TokenHash binary(32), @StaffMemberId bigint, @Enabled bit
AS
BEGIN
  SET NOCOUNT ON;
  SET XACT_ABORT ON;
  BEGIN TRANSACTION;
  EXEC airpc_auth.RequireWorkspaceOperator @TokenHash;
  IF @Enabled IS NULL THROW 51100,''Choose an account status.'',1;
  DECLARE @old bit;
  SELECT @old=Enabled FROM airpc_auth.StaffCredential WITH (UPDLOCK,HOLDLOCK) WHERE StaffMemberId=@StaffMemberId;
  IF @old IS NULL THROW 51104,''Staff account unavailable.'',1;
  IF @old<>@Enabled
  BEGIN
    UPDATE airpc_auth.StaffCredential SET Enabled=@Enabled, AuthVersion=NEWID(), LockedUntilUtc=NULL
    WHERE StaffMemberId=@StaffMemberId;
    DELETE FROM airpc_auth.StaffFailure WHERE StaffMemberId=@StaffMemberId;
  END;
  COMMIT;
END;');

  EXEC(N'CREATE OR ALTER PROCEDURE airpc_workspace.ResetStaffPassword
  @TokenHash binary(32), @StaffMemberId bigint, @PasswordHash nvarchar(512)
AS
BEGIN
  SET NOCOUNT ON;
  SET XACT_ABORT ON;
  BEGIN TRANSACTION;
  EXEC airpc_auth.RequireWorkspaceOperator @TokenHash;
  IF @PasswordHash IS NULL OR LEN(@PasswordHash)<64 OR @PasswordHash NOT LIKE N''AQ%''
     OR @PasswordHash COLLATE Latin1_General_100_BIN2 LIKE N''%[^a-zA-Z0-9+/=]%''
      THROW 51100,''Supply a valid password hash.'',1;
  UPDATE airpc_auth.StaffCredential
    SET PasswordHash=@PasswordHash, AuthVersion=NEWID(), LockedUntilUtc=NULL WHERE StaffMemberId=@StaffMemberId;
  IF @@ROWCOUNT=0 THROW 51104,''Staff account unavailable.'',1;
  DELETE FROM airpc_auth.StaffFailure WHERE StaffMemberId=@StaffMemberId;
  COMMIT;
END;');

  GRANT EXECUTE ON OBJECT::airpc_auth.ReadWorkspaceLogin TO [api-portal];
  GRANT EXECUTE ON OBJECT::airpc_auth.ReadWorkspaceSession TO [api-portal];
  GRANT EXECUTE ON OBJECT::airpc_auth.EndWorkspaceSession TO [api-portal];
  GRANT EXECUTE ON OBJECT::airpc_auth.RecordStaffFailure TO [api-portal];
  GRANT EXECUTE ON OBJECT::airpc_auth.StartStaffSession TO [api-portal];
  GRANT EXECUTE ON OBJECT::airpc_workspace.CreateStaff TO [api-portal];
  GRANT EXECUTE ON OBJECT::airpc_workspace.SetStaffEnabled TO [api-portal];
  GRANT EXECUTE ON OBJECT::airpc_workspace.ResetStaffPassword TO [api-portal];
  COMMIT TRANSACTION;
  SELECT DB_NAME() AS DatabaseName,N'Workspace identity ready' AS SetupStatus;
END TRY
BEGIN CATCH
  IF XACT_STATE()<>0 ROLLBACK TRANSACTION;
  THROW;
END CATCH;

