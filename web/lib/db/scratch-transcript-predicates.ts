import { sql, type SQL, type SQLWrapper } from "drizzle-orm";

type TranscriptColumns = {
  nodeAttemptId: SQLWrapper;
  role: SQLWrapper;
  viaOperationId: SQLWrapper;
  content: SQLWrapper;
};

// ECMAScript WhiteSpace and LineTerminator code points consumed by String.trim().
// Use a literal so PostgreSQL can prove the partial-index predicate in a generic plan.
const trimCharacters = sql.raw(
  String.raw`U&'\0009\000a\000b\000c\000d\0020\00a0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200a\2028\2029\202f\205f\3000\feff'`,
);

export function scratchTranscriptClearPredicate(t: TranscriptColumns): SQL {
  return sql`${t.nodeAttemptId} IS NULL AND ${t.role} = 'user'
    AND (${t.viaOperationId} IS NULL OR ${t.viaOperationId} NOT LIKE 'scratch-ask:%')
    AND btrim(${t.content}, ${trimCharacters}) = '/clear'`;
}

export function scratchTranscriptAssistantPredicate(t: TranscriptColumns): SQL {
  return sql`${t.nodeAttemptId} IS NULL AND ${t.role} = 'assistant'`;
}
