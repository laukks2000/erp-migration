-- Run in a DISPOSABLE api-portal database after migrations 01–05, before provisioning an operator.
-- All fixture rows are rolled back. SQL Server can still consume identity values during a rollback.
-- No run is dispatched. No network target or working password is required.
SET NOCOUNT ON;
SET XACT_ABORT ON;
IF @@TRANCOUNT <> 0 THROW 51400, 'Open a fresh Query Editor session for this test.', 1;
IF DB_NAME() <> N'api-portal' THROW 51400, 'Select your disposable api-portal database.', 1;
IF EXISTS (SELECT 1 FROM airpc_auth.OperatorAccount)
    THROW 51400, 'This test requires a disposable installation without a provisioned operator.', 1;
IF EXISTS (SELECT 1 FROM airpc_workspace.Customer WHERE CustomerKey <> 'ninamaju')
    OR EXISTS (SELECT 1 FROM airpc_workspace.StaffMember)
    OR EXISTS (SELECT 1 FROM airpc_workspace.ApiConnection)
    OR EXISTS (SELECT 1 FROM airpc_workspace.Pipeline)
    OR EXISTS (SELECT 1 FROM airpc_workspace.PipelineRun)
    THROW 51400, 'This test requires a fresh workspace.', 1;

BEGIN TRY
    BEGIN TRANSACTION;
    -- Valid IdentityV3 framing with random salt and subkey. No human password is attached.
    DECLARE @fixture varbinary(61) = 0x01000000020003345000000010 + CRYPT_GEN_RANDOM(16) + CRYPT_GEN_RANDOM(32);
    DECLARE @hash nvarchar(512) = CAST(N'' AS xml).value('xs:base64Binary(sql:variable("@fixture"))','nvarchar(512)');
    DECLARE @op binary(32) = CRYPT_GEN_RANDOM(32), @member binary(32) = CRYPT_GEN_RANDOM(32);
    DECLARE @version uniqueidentifier, @customer bigint, @other bigint, @staff bigint, @api bigint, @pipe bigint, @otherPipe bigint;
    DECLARE @json nvarchar(max);
    DECLARE @snapshot table (Json nvarchar(max));
    DECLARE @ids table (Id bigint);

    EXEC airpc_auth.BootstrapOperator @Username=N'airpc-smoke-admin', @PasswordHash=@hash;
    SELECT @version=AuthVersion FROM airpc_auth.OperatorAccount WHERE UserId=1;
    EXEC airpc_auth.StartSession @UserId=1, @ExpectedHash=@hash, @ExpectedVersion=@version, @TokenHash=@op;
    IF NOT EXISTS (SELECT 1 FROM airpc_auth.WorkspaceIdentity(@op) WHERE [Role]='operator') THROW 51401, 'Operator identity check failed.', 1;

    INSERT INTO @snapshot EXEC airpc_workspace.ReadRegistry @TokenHash=@op;
    SELECT @json=Json FROM @snapshot;
    IF ISNULL(ISJSON(@json),0)<>1 OR ISNULL(JSON_QUERY(@json,'$.staff'),N'?')<>N'[]'
      OR ISNULL(JSON_QUERY(@json,'$.connections'),N'?')<>N'[]' OR ISNULL(JSON_QUERY(@json,'$.pipelines'),N'?')<>N'[]'
      OR ISNULL(JSON_QUERY(@json,'$.runs'),N'?')<>N'[]'
        THROW 51402, 'Empty collections were not returned as empty JSON arrays.', 1;
    IF (SELECT COUNT(*) FROM OPENJSON(@json,'$.customers')) <> (SELECT COUNT(*) FROM airpc_workspace.Customer)
        THROW 51403, 'Customer snapshot count differs from SQL.', 1;

    INSERT INTO @ids EXEC airpc_workspace.CreateCustomer @op, 'smoke-a', N'Smoke A';
    SELECT @customer=Id FROM @ids;
    DELETE FROM @ids;
    INSERT INTO @ids EXEC airpc_workspace.CreateCustomer @op, 'smoke-b', N'Smoke B';
    SELECT @other=Id FROM @ids;
    DELETE FROM @ids;
    EXEC airpc_workspace.UpdateCustomer @op,@customer,N'Changed name';
    INSERT INTO @ids EXEC airpc_workspace.CreateStaff @TokenHash=@op, @CustomerId=@customer, @DisplayName=N'Smoke staff', @Username=N'smoke-staff', @PasswordHash=@hash;
    SELECT @staff=Id FROM @ids;
    DELETE FROM @ids;
    SELECT @version=AuthVersion FROM airpc_auth.StaffCredential WHERE StaffMemberId=@staff;
    EXEC airpc_auth.StartStaffSession @UserId=@staff,@ExpectedHash=@hash,@ExpectedVersion=@version,@TokenHash=@member;
    IF NOT EXISTS (SELECT 1 FROM airpc_auth.WorkspaceIdentity(@member) WHERE [Role]='staff' AND StaffMemberId=@staff AND CustomerId=@customer)
        THROW 51404, 'Staff identity is missing its expected scope.',1;

    INSERT INTO @ids EXEC airpc_workspace.CreateConnection @op,@customer,N'Unconnected test API',N'https://example.invalid','none';
    SELECT @api=Id FROM @ids;
    DELETE FROM @ids;
    INSERT INTO @ids EXEC airpc_workspace.CreatePipeline @op,@customer,N'Test pipeline',N'Integration fixture',@api;
    SELECT @pipe=Id FROM @ids;
    DELETE FROM @ids;
    INSERT INTO @ids EXEC airpc_workspace.CreatePipeline @op,@other,N'Another customer pipeline',NULL,NULL;
    SELECT @otherPipe=Id FROM @ids;
    EXEC airpc_workspace.SetPipelineApproval @op,@otherPipe,1;
    INSERT airpc_workspace.PipelineRun(CustomerId,PipelineId,StatusLabel)
        VALUES(@customer,@pipe,N'succeeded'),(@other,@otherPipe,N'succeeded');

    DELETE FROM @snapshot;
    INSERT INTO @snapshot EXEC airpc_workspace.ReadRegistry @member;
    SELECT @json=Json FROM @snapshot;
    IF (SELECT COUNT(*) FROM OPENJSON(@json,'$.customers')) <> 1 OR
       ISNULL(TRY_CAST(JSON_VALUE(@json,'$.customers[0].id') AS bigint),-1)<>@customer OR
       ISNULL(JSON_VALUE(@json,'$.customers[0].name'),N'?')<>N'Changed name' OR
       ISNULL(JSON_QUERY(@json,'$.pipelines'),N'?')<>N'[]' OR ISNULL(JSON_QUERY(@json,'$.staff'),N'?')<>N'[]' OR
       ISNULL(JSON_QUERY(@json,'$.connections'),N'?')<>N'[]' OR ISNULL(JSON_QUERY(@json,'$.runs'),N'?')<>N'[]'
        THROW 51405, 'Staff snapshot exposed data from unapproved or unrelated resources.',1;
    EXEC airpc_workspace.SetPipelineApproval @op,@pipe,1;
    DELETE FROM @snapshot;
    INSERT INTO @snapshot EXEC airpc_workspace.ReadRegistry @member;
    SELECT @json=Json FROM @snapshot;
    IF (SELECT COUNT(*) FROM OPENJSON(@json,'$.pipelines'))<>1 OR
        ISNULL(TRY_CAST(JSON_VALUE(@json,'$.pipelines[0].id') AS bigint),-1)<>@pipe OR
        (SELECT COUNT(*) FROM OPENJSON(@json,'$.runs'))<>1 OR
        ISNULL(TRY_CAST(JSON_VALUE(@json,'$.runs[0].pipelineId') AS bigint),-1)<>@pipe
        THROW 51406, 'Approved own pipeline and its run did not appear exactly once.',1;

    DECLARE @config table (SettingsJson nvarchar(max), ModulesJson nvarchar(max), Version varbinary(8));
    DECLARE @saved table (Version varbinary(8));
    INSERT INTO @config EXEC airpc_workspace.ErpReadConfig @op,@pipe;
    IF NOT EXISTS (SELECT 1 FROM @config WHERE SettingsJson=N'{}' AND ModulesJson=N'{}' AND Version IS NULL)
        THROW 51407, 'Unconfigured ERP pipeline should have an empty configuration.',1;
    INSERT INTO @saved EXEC airpc_workspace.ErpSaveConfig @TokenHash=@op,@PipelineId=@pipe,@SettingsJson=N'{"mode":"check","modules":"orders"}',@ModulesJson=N'{"orders":"document"}',@ExpectedVersion=NULL;
    DELETE FROM @config;
    INSERT INTO @config EXEC airpc_workspace.ErpReadConfig @op,@pipe;
    IF NOT EXISTS (SELECT 1 FROM @config c JOIN @saved v ON v.Version=c.Version WHERE
        JSON_VALUE(c.SettingsJson,'$.mode')='check' AND JSON_VALUE(c.ModulesJson,'$.orders')='document')
        THROW 51408, 'Settings or module catalog did not persist.',1;

    EXEC airpc_workspace.ErpAuthorizeControl @member,@pipe,0;
    IF (SELECT COUNT(*) FROM airpc_workspace.PipelineRun WHERE CustomerId=@customer AND PipelineId=@pipe)<>1
        THROW 51409, 'Checking permissions changed recorded runs.',1;

    -- Test denial last. THROW may mark the enclosing transaction uncommittable.
    DECLARE @denied bit=0;
    BEGIN TRY
        EXEC airpc_workspace.ErpReadConfig @member,@pipe;
    END TRY
    BEGIN CATCH
        IF ERROR_NUMBER()<>51103 THROW;
        SET @denied=1;
    END CATCH;
    IF @denied=0 THROW 51410, 'A staff identity could read operator-only ERP settings.',1;
    IF XACT_STATE()<>0 ROLLBACK TRANSACTION;
    SELECT N'Passed; all fixture rows rolled back' AS Verification;
END TRY
BEGIN CATCH
    IF XACT_STATE()<>0 ROLLBACK TRANSACTION;
    THROW;
END CATCH;
