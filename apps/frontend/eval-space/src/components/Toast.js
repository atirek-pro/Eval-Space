"use client";

import { useEffect } from "react";

// A notification in the bottom-right corner. "success" closes itself after a few seconds; "warning" stays until
// it's closed or its action is used. Screen readers hear success politely and warnings straight away.
const AUTO_CLOSE_MS = 5000;

export default function Toast({ kind = "success", title, message, action, onAction, onClose }) {
  useEffect(() => {
    if (kind !== "success") return;
    const t = setTimeout(onClose, AUTO_CLOSE_MS);
    return () => clearTimeout(t);
  }, [kind, onClose, title, message]);

  return (
    <div className={`toast toast--${kind}`} role={kind === "warning" ? "alert" : "status"}>
      <span className="toast__icon" aria-hidden="true">
        {kind === "warning" ? (
          <svg viewBox="0 0 20 20">
            <path d="M10 2.5 18.5 17h-17z" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
            <path d="M10 8v4M10 14.5v.25" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
          </svg>
        ) : (
          <svg viewBox="0 0 20 20">
            <circle cx="10" cy="10" r="8" fill="none" stroke="currentColor" strokeWidth="1.6" />
            <path d="m6.5 10.2 2.3 2.3 4.7-4.9" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        )}
      </span>
      <span className="toast__body">
        <span className="toast__title">{title}</span>
        {message && <span className="toast__message">{message}</span>}
        {action && (
          <button type="button" className="toast__action" onClick={onAction}>
            {action}
          </button>
        )}
      </span>
      <button type="button" className="toast__close" onClick={onClose} aria-label="Close notification">
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="m4.5 4.5 7 7m0-7-7 7" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      </button>
    </div>
  );
}
