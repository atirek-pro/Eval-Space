import { randomUUID } from "node:crypto";

import { MAX_BYTES, fileProblem, questionsFromText } from "@/lib/csv";
import { putDataset, storageConfigured } from "@/lib/storage";

// POST /api/datasets: saves a Bring-Your-Own-Data CSV to Neon Object Storage, from the frontend app's own server.
// The browser sends the file with its access token. This route asks the API who that is (GET /auth/me), checks
// the file with the same rules as the browser, and stores it as <DATASETS_FOLDER>/<random id>.csv, with the
// owner's user id saved on the file (metadata "user-id"), which the API checks before running a comparison.
// The storage credentials stay on this server; the browser never sees them.

const API_URL = (process.env.API_URL || process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000").replace(/\/+$/, "");
const FOLDER = (process.env.DATASETS_FOLDER || "datasets").replace(/^\/+|\/+$/g, ""); // no stray slashes

const reply = (status, body) => Response.json(body, { status });

// The signed-in user behind the request's access token, null if there's none, or throws if the API is unreachable.
async function currentUser(request) {
  const auth = request.headers.get("authorization");
  if (!auth?.startsWith("Bearer ")) return null;
  const res = await fetch(`${API_URL}/auth/me`, { headers: { Authorization: auth }, cache: "no-store" });
  return res.ok ? res.json() : null;
}

export async function POST(request) {
  let user;
  try {
    user = await currentUser(request);
  } catch {
    return reply(502, { detail: "Couldn't check your sign-in. Try again." });
  }
  if (!user) return reply(401, { detail: "Not signed in" });

  // refuse an oversized body before reading it (multipart adds a little on top of the file)
  if (Number(request.headers.get("content-length") || 0) > MAX_BYTES + 64 * 1024) {
    return reply(413, { detail: "The file is over 5 MB." });
  }
  let file;
  try {
    file = (await request.formData()).get("file");
  } catch {
    return reply(400, { detail: "Send the CSV as a file upload." });
  }
  if (!file || typeof file === "string") return reply(400, { detail: "Send the CSV as a file upload." });

  const problem = fileProblem(file.name, file.size);
  if (problem) return reply(file.size > MAX_BYTES ? 413 : 400, { detail: problem });
  const bytes = new Uint8Array(await file.arrayBuffer());
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return reply(400, { detail: "The file isn't UTF-8 text. Save it as a UTF-8 CSV and try again." });
  }
  const { questions, error } = questionsFromText(text);
  if (error) return reply(400, { detail: error });

  if (!storageConfigured()) return reply(503, { detail: "File storage isn't set up on this server" });
  const key = `${FOLDER}/${randomUUID()}.csv`;
  try {
    await putDataset(key, bytes, {
      "user-id": String(user.id),
      kind: "dataset",
      "original-filename": encodeURIComponent(file.name),
      questions: String(questions.length),
    });
  } catch (err) {
    console.warn(`Neon storage upload failed (key=${key}): ${err?.name}: ${err?.message}`);
    return reply(502, { detail: "Couldn't save the file to storage. Try again." });
  }
  return reply(201, { key, filename: file.name, size: bytes.length, questions: questions.length });
}
