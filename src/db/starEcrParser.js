/**
 * Parses `CREATE TABLE` definitions and `INSERT INTO ... VALUES (...)` rows
 * from a PostgreSQL pg_dump `--inserts` SQL file (e.g. `TEST-star_ecr-full_export.sql`).
 */

function splitTopLevelSqlList(text) {
  const items = [];
  let current = "";
  let inSingleQuote = false;
  let parenDepth = 0;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (inSingleQuote) {
      current += ch;
      if (ch === "'" && text[i + 1] === "'") {
        current += "'";
        i++;
      } else if (ch === "'") {
        inSingleQuote = false;
      }
      continue;
    }

    if (ch === "'") {
      inSingleQuote = true;
      current += ch;
    } else if (ch === "(") {
      parenDepth++;
      current += ch;
    } else if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      current += ch;
    } else if (ch === "," && parenDepth === 0) {
      items.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }

  if (current.trim()) {
    items.push(current.trim());
  }
  return items;
}

function parseSqlLiteral(token) {
  const trimmed = token.trim();
  if (/^NULL$/i.test(trimmed)) return null;
  if (/^true$/i.test(trimmed)) return true;
  if (/^false$/i.test(trimmed)) return false;

  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  if (/^E'[\s\S]*'$/.test(trimmed)) {
    return trimmed
      .slice(2, -1)
      .replace(/\\n/g, "\n")
      .replace(/\\r/g, "\r")
      .replace(/\\t/g, "\t")
      .replace(/''/g, "'")
      .replace(/\\\\/g, "\\");
  }
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    return Number.isSafeInteger(num) ? num : trimmed;
  }
  return trimmed;
}

function splitInsertStatements(sqlText) {
  const statements = [];
  let current = "";
  let inSingleQuote = false;

  const lines = sqlText.split(/\r?\n/);
  for (const line of lines) {
    if (!inSingleQuote && (line.startsWith("--") || line.startsWith("\\"))) {
      continue;
    }
    current += `${line}\n`;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inSingleQuote) {
        if (ch === "'" && line[i + 1] === "'") {
          i++;
        } else if (ch === "'") {
          inSingleQuote = false;
        }
      } else if (ch === "'") {
        inSingleQuote = true;
      } else if (ch === ";") {
        statements.push(current.trim());
        current = "";
      }
    }
  }
  if (current.trim()) statements.push(current.trim());
  return statements;
}

function extractValueTuples(valuesClause) {
  const tuples = [];
  let inSingleQuote = false;
  let depth = 0;
  let start = -1;

  for (let i = 0; i < valuesClause.length; i++) {
    const ch = valuesClause[i];
    if (inSingleQuote) {
      if (ch === "'" && valuesClause[i + 1] === "'") {
        i++;
      } else if (ch === "'") {
        inSingleQuote = false;
      }
      continue;
    }

    if (ch === "'") {
      inSingleQuote = true;
    } else if (ch === "(") {
      if (depth === 0) start = i + 1;
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth === 0 && start !== -1) {
        const inner = valuesClause.slice(start, i);
        tuples.push(splitTopLevelSqlList(inner).map(parseSqlLiteral));
        start = -1;
      }
    }
  }
  return tuples;
}

function parseCopyValue(raw) {
  if (raw === "\\N") return null;
  if (raw === "t") return true;
  if (raw === "f") return false;
  const unescaped = raw
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t")
    .replace(/\\\\/g, "\\");
  if (/^-?\d+(\.\d+)?$/.test(unescaped)) {
    const num = Number(unescaped);
    return Number.isSafeInteger(num) ? num : unescaped;
  }
  return unescaped;
}

function parseCopyBlocks(sqlText, schemaColumns, tables) {
  const lines = sqlText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const copyMatch = lines[i].match(
      /^COPY\s+(?:public\.)?"?([a-zA-Z0-9_]+)"?\s*(?:\(([^)]+)\))?\s+FROM\s+stdin;\s*$/i
    );
    if (!copyMatch) continue;

    const tableName = copyMatch[1].toLowerCase();
    const explicitCols = copyMatch[2]
      ? copyMatch[2].split(",").map((c) => c.trim().replace(/^"|"$/g, ""))
      : null;
    const colNames = explicitCols || schemaColumns.get(tableName) || [];
    if (!tables[tableName]) tables[tableName] = [];

    i++;
    while (i < lines.length && lines[i] !== "\\.") {
      if (lines[i].length > 0) {
        const parts = lines[i].split("\t");
        const row = {};
        for (let c = 0; c < parts.length; c++) {
          const key = colNames[c] || `col_${c}`;
          row[key] = parseCopyValue(parts[c]);
        }
        tables[tableName].push(row);
      }
      i++;
    }
  }
}

export function parseStarEcrSqlDump(sqlText) {
  const schemaColumns = new Map();
  const tables = {};

  const statements = splitInsertStatements(sqlText);
  for (const stmt of statements) {
    const createMatch = stmt.match(
      /^CREATE\s+TABLE\s+(?:public\.)?"?([a-zA-Z0-9_]+)"?\s*\(([\s\S]+)\)\s*;?$/i
    );
    if (createMatch) {
      const tableName = createMatch[1].toLowerCase();
      const body = createMatch[2];
      const defs = splitTopLevelSqlList(body);
      const cols = [];
      for (const def of defs) {
        if (/^(CONSTRAINT|PRIMARY\s+KEY|UNIQUE|FOREIGN\s+KEY|CHECK)\b/i.test(def)) continue;
        const colMatch = def.match(/^"?([a-zA-Z0-9_]+)"?\s+/);
        if (colMatch) cols.push(colMatch[1]);
      }
      schemaColumns.set(tableName, cols);
      if (!tables[tableName]) tables[tableName] = [];
      continue;
    }

    const insertMatch = stmt.match(
      /^INSERT\s+INTO\s+(?:public\.)?"?([a-zA-Z0-9_]+)"?\s*(?:\(([^)]+)\))?\s*(?:OVERRIDING\s+SYSTEM\s+VALUE\s+)?VALUES\s+([\s\S]+?)\s*;?$/i
    );
    if (insertMatch) {
      const tableName = insertMatch[1].toLowerCase();
      const explicitCols = insertMatch[2]
        ? insertMatch[2].split(",").map((c) => c.trim().replace(/^"|"$/g, ""))
        : null;
      const colNames = explicitCols || schemaColumns.get(tableName) || [];
      const tuples = extractValueTuples(insertMatch[3]);

      if (!tables[tableName]) tables[tableName] = [];
      for (const vals of tuples) {
        const row = {};
        for (let i = 0; i < vals.length; i++) {
          const key = colNames[i] || `col_${i}`;
          row[key] = vals[i];
        }
        tables[tableName].push(row);
      }
    }
  }

  parseCopyBlocks(sqlText, schemaColumns, tables);
  return { schemaColumns, tables };
}
