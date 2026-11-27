import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "@newma-desk/desk-ui/mod-theme.css";

import { WorkflowCenterApp } from "./App";
import { SessionBoard } from "./SessionBoard";
import "./styles.css";

const sessions = new URLSearchParams(window.location.search).get("workspace") === "sessions";
if (sessions) document.title = "newma看板";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {sessions ? <SessionBoard /> : <WorkflowCenterApp />}
  </StrictMode>,
);
