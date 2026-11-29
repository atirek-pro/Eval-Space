// CSV checks for Bring-Your-Own-Data datasets, shared by the browser (DataUpload.js, before uploading) and the
// upload route (src/app/api/datasets/route.js, which never trusts the browser), so both apply the same rules:
// a .csv of at most 5 MB whose first row names the columns, with a "question" column holding at least one
// question.

export const MAX_BYTES = 5 * 1024 * 1024;
export const REQUIRED_COLUMN = "question";

// A small CSV reader: commas, quoted fields with "" escapes and line breaks inside quotes, CRLF, a UTF-8 BOM.
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  const src = text.replace(/^﻿/, "");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

export function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// The questions in a CSV's text: { questions } or { error }.
export function questionsFromText(text) {
  const rows = parseCsv(text);
  const header = (rows[0] ?? []).map((h) => h.trim().toLowerCase());
  const col = header.indexOf(REQUIRED_COLUMN);
  if (col === -1) {
    return { error: `No "${REQUIRED_COLUMN}" column found. The first row must name the columns, including "${REQUIRED_COLUMN}".` };
  }
  const questions = rows.slice(1).map((r) => (r[col] ?? "").trim()).filter(Boolean);
  if (questions.length === 0) return { error: `The "${REQUIRED_COLUMN}" column has no questions in it.` };
  return { questions };
}

// Name, size and emptiness checks that don't need the file's contents: an error message, or null.
export function fileProblem(name, size) {
  if (!name.toLowerCase().endsWith(".csv")) return "Choose a .csv file.";
  if (size === 0) return "This file is empty.";
  if (size > MAX_BYTES) return `This file is ${formatSize(size)}. The limit is 5 MB.`;
  return null;
}

// Browser side: resolves to { questions } or { error } for a chosen File.
export async function checkFile(file) {
  const problem = fileProblem(file.name, file.size);
  if (problem) return { error: problem };
  return questionsFromText(await file.text());
}
