-- Run this whole query in the existing api-portal database as its administrator.
-- The change applies to the workspace read procedure and preserves its permissions.
SET NOCOUNT ON;
IF DB_NAME() <> N'api-portal' THROW 51244, 'Select the api-portal database.', 1;
IF OBJECT_ID(N'airpc_workspace.ReadRegistry',N'P') IS NULL
    THROW 51245, 'Install the registry migration on this database first.', 1;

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

SELECT N'Workspace reader updated' AS SetupStatus;
