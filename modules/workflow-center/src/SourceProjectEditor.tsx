import type { EditorFocusRequest } from "./CodeEditor";
import type { ProjectDocument, ProjectReference, createLocalSessionClient } from "./local-session-client";
import { ProjectEditor } from "./ProjectEditor";
import { useMemo, useRef } from "react";
import type { CodeQuote } from "./code-quote";

type Client = ReturnType<typeof createLocalSessionClient>;

export default function SourceProjectEditor({ taskId, client, reference, focusRequest, quote, onFileOperation }: {
  taskId: string; client: Client; reference: ProjectReference; focusRequest?: EditorFocusRequest;
  quote?: (selection: CodeQuote) => string | undefined;
  onFileOperation?: (document: ProjectDocument) => void;
}) {
  // Creation/rename already navigates the editor's live buffer. Updating the
  // parent preview must not reapply its initial line and collapse the selection.
  const initial = useRef(reference).current;
  const requestedPath = useMemo(() => ({ path: initial.path, line: initial.line, column: initial.column, focusRequest }), [initial, focusRequest]);
  return <ProjectEditor taskId={taskId} targetId={reference.targetId} client={client}
    requestedPath={requestedPath} source editable disabled={false} fileOperations={reference.sourceFileOperations === true}
    languageEnabled={reference.sourceLanguage === true} quote={quote} onFileOperation={onFileOperation} />;
}
