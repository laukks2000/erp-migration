-- Run the entire file in the api-portal database's SQL Query editor.
-- The customer key stays the same when the customer's display name changes.
SET NOCOUNT ON;
SET XACT_ABORT ON;

IF DB_NAME() <> N'api-portal'
    THROW 51200, 'Select the api-portal database before running this script.', 1;

BEGIN TRY
    BEGIN TRANSACTION;
    DECLARE @installLock int;
    EXEC @installLock = sys.sp_getapplock
        @Resource = N'airpc_workspace.install', @LockMode = 'Exclusive',
        @LockOwner = 'Transaction', @LockTimeout = 15000;
    IF @installLock < 0
        THROW 51201, 'Another workspace installation is in progress. Try again.', 1;

    IF SCHEMA_ID(N'airpc_workspace') IS NULL
        EXEC(N'CREATE SCHEMA airpc_workspace AUTHORIZATION dbo;');

    IF OBJECT_ID(N'airpc_workspace.Customer', N'U') IS NULL
    BEGIN
        CREATE TABLE airpc_workspace.Customer (
            CustomerId bigint IDENTITY(1,1) NOT NULL PRIMARY KEY,
            CustomerKey varchar(64) COLLATE Latin1_General_100_CI_AS NOT NULL UNIQUE,
            DisplayName nvarchar(160) NOT NULL,
            CreatedUtc datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
            CHECK (LEN(TRIM(CustomerKey)) > 0),
            CHECK (LEN(TRIM(DisplayName)) > 0)
        );
    END;

    IF OBJECT_ID(N'airpc_workspace.StaffMember', N'U') IS NULL
    BEGIN
        -- A directory record does not grant an account or permission to sign in.
        CREATE TABLE airpc_workspace.StaffMember (
            CustomerId bigint NOT NULL REFERENCES airpc_workspace.Customer(CustomerId),
            StaffMemberId bigint IDENTITY(1,1) NOT NULL,
            DisplayName nvarchar(160) NOT NULL,
            CreatedUtc datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
            PRIMARY KEY (CustomerId, StaffMemberId),
            CHECK (LEN(TRIM(DisplayName)) > 0)
        );
    END;

    IF OBJECT_ID(N'airpc_workspace.Pipeline', N'U') IS NULL
    BEGIN
        CREATE TABLE airpc_workspace.Pipeline (
            CustomerId bigint NOT NULL REFERENCES airpc_workspace.Customer(CustomerId),
            PipelineId bigint IDENTITY(1,1) NOT NULL,
            DisplayName nvarchar(160) NOT NULL,
            IsApproved bit NOT NULL DEFAULT (0),
            CreatedUtc datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
            PRIMARY KEY (CustomerId, PipelineId),
            CHECK (LEN(TRIM(DisplayName)) > 0)
        );
    END;

    IF OBJECT_ID(N'airpc_workspace.PipelineRun', N'U') IS NULL
    BEGIN
        -- History can be attributed to a member only within the pipeline's customer.
        CREATE TABLE airpc_workspace.PipelineRun (
            CustomerId bigint NOT NULL,
            RunId bigint IDENTITY(1,1) NOT NULL,
            PipelineId bigint NOT NULL,
            StaffMemberId bigint NULL,
            StatusLabel nvarchar(64) NOT NULL,
            RecordedUtc datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
            PRIMARY KEY (CustomerId, RunId),
            FOREIGN KEY (CustomerId, PipelineId)
                REFERENCES airpc_workspace.Pipeline(CustomerId, PipelineId),
            FOREIGN KEY (CustomerId, StaffMemberId)
                REFERENCES airpc_workspace.StaffMember(CustomerId, StaffMemberId),
            CHECK (LEN(TRIM(StatusLabel)) > 0)
        );
        CREATE INDEX IX_PipelineRun_PipelineHistory
            ON airpc_workspace.PipelineRun(CustomerId, PipelineId, RecordedUtc DESC, RunId DESC);
        CREATE INDEX IX_PipelineRun_StaffMember
            ON airpc_workspace.PipelineRun(CustomerId, StaffMemberId);
    END;

    IF NOT EXISTS (
        SELECT 1 FROM airpc_workspace.Customer WITH (UPDLOCK, HOLDLOCK)
        WHERE CustomerKey = 'ninamaju'
    )
        INSERT INTO airpc_workspace.Customer (CustomerKey, DisplayName)
        VALUES ('ninamaju', N'NINAMAJU SDN. BHD.');

    COMMIT TRANSACTION;
    SELECT DB_NAME() AS DatabaseName, N'Workspace tables ready' AS SetupStatus;
    SELECT CustomerId, CustomerKey, DisplayName
    FROM airpc_workspace.Customer WHERE CustomerKey = 'ninamaju';
END TRY
BEGIN CATCH
    IF XACT_STATE() <> 0 ROLLBACK TRANSACTION;
    THROW;
END CATCH;
