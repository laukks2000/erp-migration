-- Install after 03-identity and 04-registry. No worker, tables-to-sync or run records are seeded.
SET NOCOUNT ON;
SET XACT_ABORT ON;
IF DB_NAME() <> N'api-portal' THROW 51200, 'Select the api-portal database.', 1;
IF OBJECT_ID(N'airpc_auth.WorkspaceIdentity', N'IF') IS NULL OR OBJECT_ID(N'airpc_workspace.ApiConnection', N'U') IS NULL
    THROW 51201, 'Install the identity and registry migrations first.', 1;

BEGIN TRY
    BEGIN TRANSACTION;
    DECLARE @lock int;
    EXEC @lock = sys.sp_getapplock @Resource=N'airpc_workspace.install', @LockMode='Exclusive',
        @LockOwner='Transaction', @LockTimeout=15000;
    IF @lock < 0 THROW 51201, 'Another workspace installation is in progress.', 1;

    IF OBJECT_ID(N'airpc_workspace.ErpSetup', N'U') IS NULL
    BEGIN
        CREATE TABLE airpc_workspace.ErpSetup (
            CustomerId bigint NOT NULL,
            PipelineId bigint NOT NULL,
            SettingsJson nvarchar(max) NOT NULL CHECK (ISJSON(SettingsJson, OBJECT) = 1),
            ModulesJson nvarchar(max) NOT NULL CHECK (ISJSON(ModulesJson, OBJECT) = 1),
            ModifiedUtc datetime2(3) NOT NULL,
            ModifiedBy nvarchar(128) NOT NULL,
            ConfigVersion rowversion,
            PRIMARY KEY(CustomerId, PipelineId),
            FOREIGN KEY(CustomerId, PipelineId) REFERENCES airpc_workspace.Pipeline(CustomerId, PipelineId)
        );
    END;
    IF OBJECT_ID(N'airpc_workspace.ErpLog', N'U') IS NULL
    BEGIN
        -- The future trusted worker may append sanitized output from its own pipeline.
        -- Keep the line ending in Line when one is present in the runner output.
        CREATE TABLE airpc_workspace.ErpLog (
            CustomerId bigint NOT NULL,
            PipelineId bigint NOT NULL,
            LogId bigint IDENTITY(1,1) NOT NULL,
            RecordedUtc datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
            Line nvarchar(2048) NOT NULL,
            PRIMARY KEY(CustomerId, PipelineId, LogId),
            FOREIGN KEY(CustomerId, PipelineId) REFERENCES airpc_workspace.Pipeline(CustomerId, PipelineId)
        );
    END;

    EXEC(N'CREATE OR ALTER PROCEDURE airpc_workspace.ErpScope
        @TokenHash binary(32), @PipelineId bigint, @OperatorOnly bit,
        @CustomerId bigint OUTPUT, @Username nvarchar(128) OUTPUT
    AS
    BEGIN
        SET NOCOUNT ON;
        DECLARE @role nvarchar(16), @memberCustomer bigint;
        SELECT @role = [Role], @memberCustomer = CustomerId, @Username = Username
        FROM airpc_auth.WorkspaceIdentity(@TokenHash);
        IF @role IS NULL THROW 51101, ''Sign in to continue.'', 1;
        IF @role <> N''operator'' AND (@OperatorOnly = 1 OR @role <> N''staff'')
            THROW 51103, ''Operator access is required.'', 1;
        SET @CustomerId = NULL;
        SELECT @CustomerId = p.CustomerId
        FROM airpc_workspace.Pipeline AS p
        WHERE p.PipelineId = @PipelineId
          AND (@role = N''operator'' OR (p.CustomerId = @memberCustomer AND p.IsApproved = 1));
        IF @CustomerId IS NULL THROW 51104, ''The pipeline is unavailable.'', 1;
    END;');

    EXEC(N'CREATE OR ALTER PROCEDURE airpc_workspace.ErpReadConfig @TokenHash binary(32), @PipelineId bigint
    AS
    BEGIN
        SET NOCOUNT ON;
        DECLARE @customer bigint, @username nvarchar(128);
        EXEC airpc_workspace.ErpScope @TokenHash,@PipelineId,1,@customer OUTPUT,@username OUTPUT;
        SELECT COALESCE(s.SettingsJson,N''{}'') AS SettingsJson, COALESCE(s.ModulesJson,N''{}'') AS ModulesJson,
               s.ConfigVersion AS [Version]
        FROM (SELECT @customer AS CustomerId, @PipelineId AS PipelineId) AS p
        LEFT JOIN airpc_workspace.ErpSetup AS s ON s.CustomerId=p.CustomerId AND s.PipelineId=p.PipelineId;
    END;');

    EXEC(N'CREATE OR ALTER PROCEDURE airpc_workspace.ErpSaveConfig
        @TokenHash binary(32), @PipelineId bigint, @SettingsJson nvarchar(max), @ModulesJson nvarchar(max),
        @ExpectedVersion binary(8) = NULL
    AS
    BEGIN
        SET NOCOUNT ON;
        SET XACT_ABORT ON;
        BEGIN TRANSACTION;
        DECLARE @customer bigint, @username nvarchar(128);
        EXEC airpc_workspace.ErpScope @TokenHash,@PipelineId,1,@customer OUTPUT,@username OUTPUT;
        IF COALESCE(ISJSON(@SettingsJson, OBJECT),0) <> 1 OR COALESCE(ISJSON(@ModulesJson, OBJECT),0) <> 1
            THROW 51100, ''The settings and catalog must be JSON objects.'', 1;
        DECLARE @existing binary(8);
        DECLARE @result TABLE ([Version] binary(8));
        SELECT @existing = s.ConfigVersion FROM airpc_workspace.ErpSetup AS s WITH (UPDLOCK, HOLDLOCK)
        WHERE s.CustomerId=@customer AND s.PipelineId=@PipelineId;
        IF (@existing IS NULL AND @ExpectedVersion IS NOT NULL)
           OR (@existing IS NOT NULL AND (@ExpectedVersion IS NULL OR @existing<>@ExpectedVersion))
            THROW 51109, ''The settings changed. Reload before saving.'', 1;
        IF @existing IS NULL
            INSERT airpc_workspace.ErpSetup(CustomerId,PipelineId,SettingsJson,ModulesJson,ModifiedUtc,ModifiedBy)
            OUTPUT inserted.ConfigVersion INTO @result
            VALUES(@customer,@PipelineId,@SettingsJson,@ModulesJson,SYSUTCDATETIME(),@username);
        ELSE
            UPDATE airpc_workspace.ErpSetup
            SET SettingsJson=@SettingsJson,ModulesJson=@ModulesJson,ModifiedUtc=SYSUTCDATETIME(),ModifiedBy=@username
            OUTPUT inserted.ConfigVersion INTO @result
            WHERE CustomerId=@customer AND PipelineId=@PipelineId;
        COMMIT TRANSACTION;
        SELECT [Version] FROM @result;
    END;');

    EXEC(N'CREATE OR ALTER PROCEDURE airpc_workspace.ErpReadLog
        @TokenHash binary(32), @PipelineId bigint, @After bigint = 0
    AS
    BEGIN
        SET NOCOUNT ON;
        DECLARE @customer bigint, @username nvarchar(128);
        EXEC airpc_workspace.ErpScope @TokenHash,@PipelineId,1,@customer OUTPUT,@username OUTPUT;
        IF @After < 0 THROW 51100, ''Invalid log cursor.'', 1;
        SELECT TOP (101) LogId, Line FROM airpc_workspace.ErpLog
        WHERE CustomerId=@customer AND PipelineId=@PipelineId AND LogId>@After ORDER BY LogId;
        SELECT CAST(CASE WHEN EXISTS(
            SELECT 1 FROM airpc_workspace.PipelineRun WHERE CustomerId=@customer AND PipelineId=@PipelineId AND StatusLabel=N''running''
        ) THEN 1 ELSE 0 END AS bit) AS Running;
    END;');

    EXEC(N'CREATE OR ALTER PROCEDURE airpc_workspace.ErpAuthorizeControl
        @TokenHash binary(32), @PipelineId bigint, @IsStop bit
    AS
    BEGIN
        SET NOCOUNT ON;
        DECLARE @customer bigint, @username nvarchar(128);
        EXEC airpc_workspace.ErpScope @TokenHash,@PipelineId,@IsStop,@customer OUTPUT,@username OUTPUT;
        IF @IsStop=0 AND NOT EXISTS(
            SELECT 1 FROM airpc_workspace.Pipeline p LEFT JOIN airpc_workspace.ApiConnection c
            ON c.CustomerId=p.CustomerId AND c.ConnectionId=p.ConnectionId
            WHERE p.CustomerId=@customer AND p.PipelineId=@PipelineId
              AND p.IsApproved=1 AND (p.ConnectionId IS NULL OR c.Enabled=1)
        ) THROW 51109, ''Pipeline approval and an enabled connection are required.'', 1;
    END;');

    GRANT EXECUTE ON OBJECT::airpc_workspace.ErpReadConfig TO [api-portal];
    GRANT EXECUTE ON OBJECT::airpc_workspace.ErpSaveConfig TO [api-portal];
    GRANT EXECUTE ON OBJECT::airpc_workspace.ErpReadLog TO [api-portal];
    GRANT EXECUTE ON OBJECT::airpc_workspace.ErpAuthorizeControl TO [api-portal];
    COMMIT TRANSACTION;
    SELECT DB_NAME() AS DatabaseName, N'ERP setup and logs ready' AS SetupStatus;
END TRY
BEGIN CATCH
    IF XACT_STATE() <> 0 ROLLBACK TRANSACTION;
    THROW;
END CATCH;
