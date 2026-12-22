import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

const lineageField = (sql: SqlClient.SqlClient, alias: string) => (path: string) =>
  sql`json_extract(${sql.literal(`${alias}.payload_json`)}, ${sql.literal(`'${path}'`)})`;

const isOwnedSubagentSql = (
  sql: SqlClient.SqlClient,
  field: (path: string) => Statement.Fragment,
) =>
  sql`${field("$.lineage.relationshipToParent")} IS 'subagent'
    AND ${field("$.lineage.independent")} IS NOT 1`;

// SQL counterpart of isOwnedSubagentThread and its local lineage parent.
export const ownedSubagentParentSql = (sql: SqlClient.SqlClient, alias: string) => {
  const field = lineageField(sql, alias);
  return sql`CASE WHEN ${isOwnedSubagentSql(sql, field)}
    THEN ${field("$.lineage.parentThreadId")} END`;
};

// Match the lineage used by the sidebar snapshot when it trims older settled threads.
export const isListedThreadLineageSql = (
  sql: SqlClient.SqlClient,
  alias: string,
  field: (path: string) => Statement.Fragment = lineageField(sql, alias),
) =>
  sql`${field("$.lineage.sideChat")} IS NOT 1
    AND NOT (${isOwnedSubagentSql(sql, field)})
    AND ${field("$.lineage.workflowStep")} IS NOT 1`;
