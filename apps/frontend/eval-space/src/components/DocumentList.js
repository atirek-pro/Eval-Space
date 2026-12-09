"use client";

import { formatSize } from "@/lib/csv";

// RAG Playground, step 2: the files inside the uploaded ZIP, as POST /rag/upload listed them
// ({ name, folder, type, size } each; folder is the path inside the ZIP, "" at the top).
export default function DocumentList({ documents }) {
  const bytes = documents.reduce((n, d) => n + d.size, 0);

  return (
    <div className="doclist">
      <div className="doclist__bar">
        <span className="doclist__summary">
          <strong>{documents.length} {documents.length === 1 ? "file" : "files"}</strong> · {formatSize(bytes)}
        </span>
      </div>
      <div className="doclist__scroll" tabIndex={0} role="region" aria-label="Documents">
        <table className="doclist__table">
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Type</th>
              <th scope="col">Size</th>
            </tr>
          </thead>
          <tbody>
            {documents.map((d) => {
              const type = d.type.toLowerCase();
              return (
                <tr key={`${d.folder}/${d.name}`}>
                  <th scope="row">
                    <span className="doclist__name">
                      <FileIcon type={type} />
                      <span className="doclist__text">
                        <span className="doclist__file">{d.name}</span>
                        {d.folder && <span className="doclist__folder">{d.folder}/</span>}
                      </span>
                    </span>
                  </th>
                  <td>{d.type ? <span className={`doclist__type is-${type}`}>{d.type}</span> : <span className="doclist__num">—</span>}</td>
                  <td className="doclist__num">{formatSize(d.size)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// a page with a folded corner, tinted by file type
function FileIcon({ type }) {
  return (
    <svg className={`doclist__icon is-${type}`} viewBox="0 0 24 24" aria-hidden="true">
      <path d="M6.5 2.75h7.25L18.5 7.5v12.75a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1V3.75a1 1 0 0 1 1-1z" fill="currentColor" fillOpacity=".14" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
      <path d="M13.5 2.75V7a.75.75 0 0 0 .75.75h4.25M8.5 12h7M8.5 15h7M8.5 18h4.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
