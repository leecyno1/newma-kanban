import { expect, it } from "vitest";
import { localBoardHostIdentity } from "./local-board-host";

it("accepts only explicit same-computer, cross-origin Newma bindings", () => {
  const url = "http://127.0.0.1:18967/?host=newma&parentOrigin=http://localhost:8789&project=workflow-center-suite&workspace=local-test";
  expect(localBoardHostIdentity(url)).toEqual({ parentOrigin: "http://localhost:8789", projectId: "workflow-center-suite", workspaceId: "local-test", modId: "workflow-sessions" });
  for (const invalid of [url.replace("host=newma", "host=other"), url.replace("http://localhost:8789", "https://remote.example"),
    url.replace("http://localhost:8789", "http://127.0.0.1:18967"), url.replace("project=workflow-center-suite", "project=../other"),
    url.replace("127.0.0.1:18967", "remote.example"), url.replace("http://localhost:8789", "http://user:pass@localhost:8789")]) {
    expect(localBoardHostIdentity(invalid)).toBeUndefined();
  }
});
