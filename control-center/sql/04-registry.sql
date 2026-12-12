-- Apply to the existing api-portal database after 01, 02 and 03.
-- The installer preserves existing customer, identity, pipeline and run records.
SET NOCOUNT ON;
SET XACT_ABORT ON;

IF DB_NAME() <> N'api-portal' THROW 51240, 'Select the api-portal database.', 1;
IF OBJECT_ID(N'airpc_auth.WorkspaceIdentity', N'IF') IS NULL
   OR OBJECT_ID(N'airpc_auth.StaffCredential', N'U') IS NULL
   OR OBJECT_ID(N'airpc_workspace.PipelineRun', N'U') IS NULL
    THROW 51241, 'Install the workspace and identity migrations before 04.', 1;
IF NOT EXISTS (SELECT 1 FROM sys.database_principals WHERE name=N'api-portal' AND type='E')
    THROW 51242, 'The api-portal managed identity is missing.', 1;

BEGIN TRY
    BEGIN TRANSACTION;
    DECLARE @lockResult int;
    EXEC @lockResult = sys.sp_getapplock
        @Resource = N'airpc_workspace.install', @LockMode = 'Exclusive',
        @LockOwner = 'Transaction', @LockTimeout = 15000;
    IF @lockResult < 0 THROW 51243, 'Workspace installation is already running.', 1;

    IF OBJECT_ID(N'airpc_workspace.ApiConnection', N'U') IS NULL
    BEGIN
        CREATE TABLE airpc_workspace.ApiConnection (
            CustomerId bigint NOT NULL REFERENCES airpc_workspace.Customer(CustomerId),
            ConnectionId bigint IDENTITY(1,1) NOT NULL UNIQUE,
            DisplayName nvarchar(160) NOT NULL,
            BaseUrl nvarchar(2048) NOT NULL,
            AuthType varchar(16) COLLATE Latin1_General_100_BIN2 NOT NULL,
            Enabled bit NOT NULL DEFAULT (1),
            CreatedUtc datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
            PRIMARY KEY(CustomerId, ConnectionId),
            CHECK (LEN(TRIM(DisplayName)) > 0),
            CHECK (AuthType IN ('none','apiKey','oauth2','signed')),
            CHECK (BaseUrl LIKE 'https://_%' AND CHARINDEX('?', BaseUrl) = 0 AND CHARINDEX('#', BaseUrl) = 0)
        );
    END;

    IF COL_LENGTH(N'airpc_workspace.Pipeline', N'Description') IS NULL
        ALTER TABLE airpc_workspace.Pipeline ADD Description nvarchar(2000) NULL;
    IF COL_LENGTH(N'airpc_workspace.Pipeline', N'ConnectionId') IS NULL
        ALTER TABLE airpc_workspace.Pipeline ADD ConnectionId bigint NULL;
    IF OBJECT_ID(N'airpc_workspace.FK_Pipeline_ApiConnection',N'F') IS NULL
        EXEC(N'ALTER TABLE airpc_workspace.Pipeline WITH CHECK ADD CONSTRAINT FK_Pipeline_ApiConnection
            FOREIGN KEY (CustomerId, ConnectionId) REFERENCES airpc_workspace.ApiConnection(CustomerId, ConnectionId);');

    -- The HTTP routes use a single pipeline ID. The composite key additionally enforces tenant ownership.
    IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id=OBJECT_ID(N'airpc_workspace.Pipeline') AND name=N'UX_Pipeline_PipelineId')
        CREATE UNIQUE INDEX UX_Pipeline_PipelineId ON airpc_workspace.Pipeline(PipelineId);

    IF COL_LENGTH(N'airpc_workspace.PipelineRun', N'ActorUsername') IS NULL
        ALTER TABLE airpc_workspace.PipelineRun ADD ActorUsername nvarchar(128) NULL;
    IF COL_LENGTH(N'airpc_workspace.PipelineRun', N'StartedUtc') IS NULL
        ALTER TABLE airpc_workspace.PipelineRun ADD StartedUtc datetime2(3) NULL;
    IF COL_LENGTH(N'airpc_workspace.PipelineRun', N'FinishedUtc') IS NULL
        ALTER TABLE airpc_workspace.PipelineRun ADD FinishedUtc datetime2(3) NULL;
    IF COL_LENGTH(N'airpc_workspace.PipelineRun', N'ResultMessage') IS NULL
        ALTER TABLE airpc_workspace.PipelineRun ADD ResultMessage nvarchar(2000) NULL;

    EXEC(N'CREATE OR ALTER PROCEDURE airpc_workspace.VerifyOperator
    @TokenHash binary(32)
AS
BEGIN
    SET NOCOUNT ON;
    DECLARE @role varchar(16);
    SELECT @role = [Role] FROM airpc_auth.WorkspaceIdentity(@TokenHash);
    IF @role IS NULL THROW 51101, ''Sign in to continue.'', 1;
    IF @role <> ''operator'' THROW 51103, ''Operator access required.'', 1;
END;');

    EXEC(N'CREATE OR ALTER PROCEDURE airpc_workspace.ReadRegistry
    @TokenHash binary(32)
AS
BEGIN
    SET NOCOUNT ON;
    DECLARE @role varchar(16), @customerId bigint;
    SELECT @role=[Role], @customerId=CustomerId
    FROM airpc_auth.WorkspaceIdentity(@TokenHash);
    IF @role IS NULL THROW 51101, ''Sign in to continue.'', 1;
    IF @role NOT IN (''operator'',''staff'') OR (@role=''staff'' AND @customerId IS NULL)
        THROW 51103, ''Workspace access denied.'', 1;

    SELECT (
        SELECT JSON_QUERY(ISNULL((
            SELECT CONVERT(varchar(20), c.CustomerId) AS id, c.CustomerKey AS [key], c.DisplayName AS name
            FROM airpc_workspace.Customer c
            WHERE @role=''operator'' OR c.CustomerId=@customerId
            ORDER BY c.DisplayName,c.CustomerId FOR JSON PATH, INCLUDE_NULL_VALUES
        ), N''[]'')) AS customers,
        JSON_QUERY(ISNULL((
            SELECT CONVERT(varchar(20), m.StaffMemberId) AS id, CONVERT(varchar(20), m.CustomerId) AS customerId,
                   m.DisplayName AS displayName, a.Username AS username, ISNULL(a.Enabled,CONVERT(bit,0)) AS enabled
            FROM airpc_workspace.StaffMember m
            LEFT JOIN airpc_auth.StaffCredential a ON a.StaffMemberId=m.StaffMemberId AND a.CustomerId=m.CustomerId
            WHERE @role=''operator''
            ORDER BY m.DisplayName,m.StaffMemberId FOR JSON PATH, INCLUDE_NULL_VALUES
        ), N''[]'')) AS staff,
        JSON_QUERY(ISNULL((
            SELECT CONVERT(varchar(20), c.ConnectionId) AS id, CONVERT(varchar(20), c.CustomerId) AS customerId,
                   c.DisplayName AS name, c.BaseUrl AS baseUrl, c.AuthType AS authType, c.Enabled AS enabled
            FROM airpc_workspace.ApiConnection c WHERE @role=''operator''
            ORDER BY c.DisplayName,c.ConnectionId FOR JSON PATH, INCLUDE_NULL_VALUES
        ), N''[]'')) AS connections,
        JSON_QUERY(ISNULL((
            SELECT CONVERT(varchar(20), p.PipelineId) AS id, CONVERT(varchar(20), p.CustomerId) AS customerId,
                   CASE WHEN @role=''operator'' THEN CONVERT(varchar(20),p.ConnectionId) END AS connectionId,
                   ISNULL(c.Enabled,CONVERT(bit,1)) AS connectionEnabled, p.DisplayName AS name,
                   p.Description AS description, p.IsApproved AS approved
            FROM airpc_workspace.Pipeline p
            LEFT JOIN airpc_workspace.ApiConnection c ON c.ConnectionId=p.ConnectionId AND c.CustomerId=p.CustomerId
            WHERE @role=''operator'' OR (p.CustomerId=@customerId AND p.IsApproved=1)
            ORDER BY p.DisplayName,p.PipelineId FOR JSON PATH, INCLUDE_NULL_VALUES
        ), N''[]'')) AS pipelines,
        JSON_QUERY(ISNULL((
            SELECT CONVERT(varchar(20), r.RunId) AS id, CONVERT(varchar(20), r.PipelineId) AS pipelineId,
                   CONVERT(varchar(20), r.CustomerId) AS customerId,
                   COALESCE(r.ActorUsername,m.DisplayName) AS actor, r.StatusLabel AS status,
                   CONVERT(varchar(27),r.RecordedUtc,126)+''Z'' AS requestedAt,
                   CONVERT(varchar(27),r.StartedUtc,126)+''Z'' AS startedAt,
                   CONVERT(varchar(27),r.FinishedUtc,126)+''Z'' AS finishedAt, r.ResultMessage AS message
            FROM airpc_workspace.PipelineRun r
            LEFT JOIN airpc_workspace.StaffMember m ON m.StaffMemberId=r.StaffMemberId AND m.CustomerId=r.CustomerId
            WHERE @role=''operator'' OR (r.CustomerId=@customerId AND EXISTS (
                SELECT 1
                FROM airpc_workspace.Pipeline approved
                WHERE approved.CustomerId=r.CustomerId AND approved.PipelineId=r.PipelineId AND approved.IsApproved=1
            ))
            ORDER BY r.RecordedUtc DESC,r.RunId DESC FOR JSON PATH, INCLUDE_NULL_VALUES
        ), N''[]'')) AS runs
        FOR JSON PATH, WITHOUT_ARRAY_WRAPPER
    ) AS Json;
END;');

    EXEC(N'CREATE OR ALTER PROCEDURE airpc_workspace.CreateCustomer
    @TokenHash binary(32), @CustomerKey varchar(64), @Name nvarchar(160)
AS
BEGIN
    SET NOCOUNT ON;
    EXEC airpc_workspace.VerifyOperator @TokenHash = @TokenHash;
    SET @Name = TRIM(@Name);
    IF NULLIF(@Name, N'''') IS NULL THROW 51100, ''Enter a display name.'', 1;
    IF @CustomerKey IS NULL OR LEN(@CustomerKey)=0 OR @CustomerKey COLLATE Latin1_General_100_BIN2 LIKE ''%[^a-z0-9_-]%''
       OR LEFT(@CustomerKey,1) COLLATE Latin1_General_100_BIN2 NOT LIKE ''[a-z0-9]''
        THROW 51100, ''Invalid customer key.'', 1;
    BEGIN TRY
        INSERT airpc_workspace.Customer(CustomerKey,DisplayName) VALUES(@CustomerKey,@Name);
        SELECT CONVERT(bigint,SCOPE_IDENTITY()) AS Id;
    END TRY
    BEGIN CATCH
        IF ERROR_NUMBER() IN (2601,2627) THROW 51109, ''This customer key is already in use.'', 1;
        THROW;
    END CATCH;
END;');

    EXEC(N'CREATE OR ALTER PROCEDURE airpc_workspace.UpdateCustomer
    @TokenHash binary(32), @CustomerId bigint, @Name nvarchar(160)
AS
BEGIN
    SET NOCOUNT ON;
    EXEC airpc_workspace.VerifyOperator @TokenHash = @TokenHash;
    SET @Name = TRIM(@Name);
    IF NULLIF(@Name, N'''') IS NULL THROW 51100, ''Enter a display name.'', 1;
    UPDATE airpc_workspace.Customer SET DisplayName=@Name WHERE CustomerId=@CustomerId;
    IF @@ROWCOUNT=0 THROW 51104, ''Customer not found.'', 1;
END;');

    EXEC(N'CREATE OR ALTER PROCEDURE airpc_workspace.CreateConnection
    @TokenHash binary(32), @CustomerId bigint, @Name nvarchar(160), @BaseUrl nvarchar(2048), @AuthType varchar(16)
AS
BEGIN
    SET NOCOUNT ON;
    EXEC airpc_workspace.VerifyOperator @TokenHash = @TokenHash;
    SET @Name = TRIM(@Name);
    IF NULLIF(@Name, N'''') IS NULL THROW 51100, ''Enter a display name.'', 1;
    IF @AuthType IS NULL OR @AuthType COLLATE Latin1_General_100_BIN2 NOT IN (''none'',''apiKey'',''oauth2'',''signed'')
        THROW 51100, ''Choose an authentication type.'', 1;
    IF @BaseUrl IS NULL OR @BaseUrl NOT LIKE N''https://_%''
       OR CHARINDEX(N''?'',@BaseUrl)>0 OR CHARINDEX(N''#'',@BaseUrl)>0 OR CHARINDEX(N'' '',@BaseUrl)>0
       OR CHARINDEX(N''@'',LEFT(@BaseUrl, CHARINDEX(N''/'',@BaseUrl+N''/'',9)-1))>0
        THROW 51100, ''Supply an HTTPS base URL without credentials, query or fragment.'', 1;
    IF NOT EXISTS (SELECT 1 FROM airpc_workspace.Customer WHERE CustomerId=@CustomerId)
        THROW 51104, ''Customer not found.'', 1;
    INSERT airpc_workspace.ApiConnection(CustomerId,DisplayName,BaseUrl,AuthType)
        VALUES(@CustomerId,@Name,@BaseUrl,@AuthType);
    SELECT CONVERT(bigint,SCOPE_IDENTITY()) AS Id;
END;');

    EXEC(N'CREATE OR ALTER PROCEDURE airpc_workspace.UpdateConnection
    @TokenHash binary(32), @ConnectionId bigint, @Name nvarchar(160), @BaseUrl nvarchar(2048), @AuthType varchar(16)
AS
BEGIN
    SET NOCOUNT ON;
    EXEC airpc_workspace.VerifyOperator @TokenHash = @TokenHash;
    SET @Name = TRIM(@Name);
    IF NULLIF(@Name, N'''') IS NULL THROW 51100, ''Enter a display name.'', 1;
    IF @AuthType IS NULL OR @AuthType COLLATE Latin1_General_100_BIN2 NOT IN (''none'',''apiKey'',''oauth2'',''signed'')
        THROW 51100, ''Choose an authentication type.'', 1;
    IF @BaseUrl IS NULL OR @BaseUrl NOT LIKE N''https://_%''
       OR CHARINDEX(N''?'',@BaseUrl)>0 OR CHARINDEX(N''#'',@BaseUrl)>0 OR CHARINDEX(N'' '',@BaseUrl)>0
       OR CHARINDEX(N''@'',LEFT(@BaseUrl, CHARINDEX(N''/'',@BaseUrl+N''/'',9)-1))>0
        THROW 51100, ''Supply an HTTPS base URL without credentials, query or fragment.'', 1;
    UPDATE airpc_workspace.ApiConnection SET DisplayName=@Name,BaseUrl=@BaseUrl,AuthType=@AuthType
    WHERE ConnectionId=@ConnectionId;
    IF @@ROWCOUNT=0 THROW 51104, ''Connection not found.'', 1;
END;');

    EXEC(N'CREATE OR ALTER PROCEDURE airpc_workspace.SetConnectionEnabled
    @TokenHash binary(32), @ConnectionId bigint, @Enabled bit
AS
BEGIN
    SET NOCOUNT ON;
    EXEC airpc_workspace.VerifyOperator @TokenHash = @TokenHash;
    IF @Enabled IS NULL THROW 51100, ''Select a connection status.'', 1;
    UPDATE airpc_workspace.ApiConnection SET Enabled=@Enabled WHERE ConnectionId=@ConnectionId;
    IF @@ROWCOUNT=0 THROW 51104, ''Connection not found.'', 1;
END;');

    EXEC(N'CREATE OR ALTER PROCEDURE airpc_workspace.CreatePipeline
    @TokenHash binary(32), @CustomerId bigint, @Name nvarchar(160), @Description nvarchar(2000)=NULL, @ConnectionId bigint=NULL
AS
BEGIN
    SET NOCOUNT ON;
    EXEC airpc_workspace.VerifyOperator @TokenHash = @TokenHash;
    SET @Name = TRIM(@Name);
    IF NULLIF(@Name, N'''') IS NULL THROW 51100, ''Enter a display name.'', 1;
    IF NOT EXISTS (SELECT 1 FROM airpc_workspace.Customer WHERE CustomerId=@CustomerId)
        THROW 51104, ''Customer not found.'', 1;
    IF @ConnectionId IS NOT NULL AND NOT EXISTS
          (SELECT 1 FROM airpc_workspace.ApiConnection WHERE ConnectionId=@ConnectionId AND CustomerId=@CustomerId)
        THROW 51100, ''Select an API connection belonging to this customer.'', 1;
    INSERT airpc_workspace.Pipeline(CustomerId,DisplayName,Description,ConnectionId,IsApproved)
    VALUES(@CustomerId,@Name,@Description,@ConnectionId,0);
    SELECT CONVERT(bigint,SCOPE_IDENTITY()) AS Id;
END;');

    EXEC(N'CREATE OR ALTER PROCEDURE airpc_workspace.UpdatePipeline
    @TokenHash binary(32), @PipelineId bigint, @Name nvarchar(160), @Description nvarchar(2000)=NULL, @ConnectionId bigint=NULL, @ReplaceConnection bit=1
AS
BEGIN
    SET NOCOUNT ON;
    EXEC airpc_workspace.VerifyOperator @TokenHash = @TokenHash;
    SET @Name = TRIM(@Name);
    IF NULLIF(@Name, N'''') IS NULL THROW 51100, ''Enter a display name.'', 1;
    DECLARE @CustomerId bigint;
    SELECT @CustomerId=CustomerId FROM airpc_workspace.Pipeline WHERE PipelineId=@PipelineId;
    IF @CustomerId IS NULL THROW 51104, ''Pipeline not found.'', 1;
    IF @ReplaceConnection=1
    BEGIN
        IF @ConnectionId IS NOT NULL AND NOT EXISTS
          (SELECT 1 FROM airpc_workspace.ApiConnection WHERE ConnectionId=@ConnectionId AND CustomerId=@CustomerId)
        THROW 51100, ''Select an API connection belonging to this customer.'', 1;
    END;
    UPDATE airpc_workspace.Pipeline
       SET DisplayName=@Name, Description=@Description,
           ConnectionId=CASE WHEN @ReplaceConnection=1 THEN @ConnectionId ELSE ConnectionId END
    WHERE CustomerId=@CustomerId AND PipelineId=@PipelineId;
    IF @@ROWCOUNT=0 THROW 51104, ''Pipeline not found.'', 1;
END;');

    EXEC(N'CREATE OR ALTER PROCEDURE airpc_workspace.SetPipelineApproval
    @TokenHash binary(32), @PipelineId bigint, @Approved bit
AS
BEGIN
    SET NOCOUNT ON;
    EXEC airpc_workspace.VerifyOperator @TokenHash = @TokenHash;
    IF @Approved IS NULL THROW 51100, ''Choose an approval status.'', 1;
    UPDATE airpc_workspace.Pipeline SET IsApproved=@Approved WHERE PipelineId=@PipelineId;
    IF @@ROWCOUNT=0 THROW 51104, ''Pipeline not found.'', 1;
END;');

    GRANT EXECUTE ON OBJECT::airpc_workspace.VerifyOperator TO [api-portal];
    GRANT EXECUTE ON OBJECT::airpc_workspace.ReadRegistry TO [api-portal];
    GRANT EXECUTE ON OBJECT::airpc_workspace.CreateCustomer TO [api-portal];
    GRANT EXECUTE ON OBJECT::airpc_workspace.UpdateCustomer TO [api-portal];
    GRANT EXECUTE ON OBJECT::airpc_workspace.CreateConnection TO [api-portal];
    GRANT EXECUTE ON OBJECT::airpc_workspace.UpdateConnection TO [api-portal];
    GRANT EXECUTE ON OBJECT::airpc_workspace.SetConnectionEnabled TO [api-portal];
    GRANT EXECUTE ON OBJECT::airpc_workspace.CreatePipeline TO [api-portal];
    GRANT EXECUTE ON OBJECT::airpc_workspace.UpdatePipeline TO [api-portal];
    GRANT EXECUTE ON OBJECT::airpc_workspace.SetPipelineApproval TO [api-portal];

    COMMIT TRANSACTION;
    SELECT DB_NAME() AS DatabaseName, N'Workspace registry ready' AS SetupStatus;
END TRY
BEGIN CATCH
    IF XACT_STATE() <> 0 ROLLBACK TRANSACTION;
    THROW;
END CATCH;
