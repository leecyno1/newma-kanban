// @vitest-environment jsdom
import React, { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ModelPicker } from "../../modules/workflow-center/src/ModelPicker";

afterEach(cleanup);
const models = [{ id: "codex-fast", label: "快速模型" }, { id: "codex-deep", label: "深入模型" }];
function Harness({ disabled = false, changed = (_: string) => {}, scope = "one" }) {
  const [value, setValue] = useState("codex-fast");
  return <div className="kb-run-form"><ModelPicker key={scope} label="模型" models={models} value={value} disabled={disabled}
    change={value => { setValue(value); changed(value); }} /><textarea data-kb-composer aria-label="需求" defaultValue="保留需求" /></div>;
}
function focus() { const input = screen.getByRole("combobox", { name: "模型" }); input.focus(); fireEvent.focus(input); return input; }

it("opens with the dropdown button and returns to the preserved draft after selection", () => {
  const changed = vi.fn(); render(<Harness changed={changed} />);
  const toggle = screen.getByRole("button", { name: "选择模型" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "模型" }));
  fireEvent.click(screen.getByRole("option", { name: /深入模型/ }));
  expect(changed).toHaveBeenCalledExactlyOnceWith("codex-deep");
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  const composer = screen.getByRole("textbox", { name: "需求" }) as HTMLTextAreaElement;
  expect(composer.value).toBe("保留需求");
  expect(document.activeElement).toBe(composer);
});

it("cannot select an arbitrary model when the original service requires a verified catalog", () => {
  const changed = vi.fn();
  render(<ModelPicker label="模型" value="" models={models} change={changed} allowCustom={false} />);
  const input = focus();
  fireEvent.change(input, { target: { value: "vendor/unknown" } });
  expect(screen.queryByText("使用自定义模型")).toBeNull();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(changed).not.toHaveBeenCalled();
});

it("does not confirm or dismiss a model search with modified Enter or Escape", () => {
  const changed = vi.fn(); render(<Harness changed={changed} />); const input = focus();
  fireEvent.change(input, { target: { value: "vendor/pending" } });
  for (const modifier of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { shiftKey: true }]) {
    fireEvent.keyDown(input, { key: "Enter", ...modifier });
    fireEvent.keyDown(input, { key: "Escape", ...modifier });
  }
  expect(changed).not.toHaveBeenCalled();
  expect(screen.getByRole("listbox")).toBeTruthy();
  expect((input as HTMLInputElement).value).toBe("vendor/pending");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(changed).toHaveBeenCalledExactlyOnceWith("vendor/pending");
});

it("chooses with arrows and Enter, closes locally and returns focus to the untouched composer", () => {
  const changed = vi.fn(); render(<Harness changed={changed} />); const input = focus();
  expect(screen.getAllByRole("option")).toHaveLength(3);
  fireEvent.keyDown(input, { key: "ArrowDown" });
  const active = document.getElementById(input.getAttribute("aria-activedescendant")!);
  expect(active?.textContent).toContain("深入模型");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(changed).toHaveBeenLastCalledWith("codex-deep");
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "需求" }));
  expect((document.activeElement as HTMLTextAreaElement).value).toBe("保留需求");
});

it("filters names and identifiers, supports custom models and returning to CLI defaults", () => {
  const changed = vi.fn(); render(<Harness changed={changed} />); const input = focus();
  fireEvent.change(input, { target: { value: "深入" } });
  expect(screen.queryByRole("option", { name: /快速模型/ })).toBeNull();
  fireEvent.click(screen.getByRole("option", { name: /深入模型/ }));
  expect(changed).toHaveBeenLastCalledWith("codex-deep");
  focus(); fireEvent.change(input, { target: { value: "vendor/custom-v2" } });
  fireEvent.keyDown(input, { key: "Enter" }); expect(changed).toHaveBeenLastCalledWith("vendor/custom-v2");
  focus(); fireEvent.click(screen.getByRole("option", { name: "沿用 CLI 配置" }));
  expect(changed).toHaveBeenLastCalledWith("");
});

it("keeps the selected model unchanged while searching and discards an unconfirmed query", () => {
  const changed = vi.fn(); render(<Harness changed={changed} />); const input = focus();
  fireEvent.change(input, { target: { value: "深入" } });
  expect(changed).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: "Escape" });
  expect((input as HTMLInputElement).value).toBe("codex-fast");
  expect(changed).not.toHaveBeenCalled();
  focus(); fireEvent.change(input, { target: { value: "custom-pending" } });
  fireEvent.blur(input, { relatedTarget: screen.getByRole("textbox", { name: "需求" }) });
  expect((input as HTMLInputElement).value).toBe("codex-fast");
  expect(changed).not.toHaveBeenCalled();
  focus(); fireEvent.change(input, { target: { value: "vendor/custom-v2" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(changed).toHaveBeenCalledOnce();
  expect(changed).toHaveBeenCalledWith("vendor/custom-v2");
});

it("selects the best available model on Enter when searching by label", () => {
  const changed = vi.fn(); render(<Harness changed={changed} />); const input = focus();
  fireEvent.change(input, { target: { value: "深入" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(changed).toHaveBeenCalledOnce();
  expect(changed).toHaveBeenCalledWith("codex-deep");
});

it("prefers an exact model identifier over an earlier partial match", () => {
  const changed = vi.fn();
  function Exact() {
    const [value, setValue] = useState("");
    return <ModelPicker label="模型" value={value} models={[{ id: "model-small-extra", label: "Extra" }, { id: "model-small", label: "Small" }]}
      change={next => { changed(next); setValue(next); }} />;
  }
  render(<Exact />); const input = focus();
  fireEvent.change(input, { target: { value: "model-small" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(changed).toHaveBeenCalledWith("model-small");
});

it("does not change execution settings when confirming the already selected model", () => {
  const changed = vi.fn(); render(<Harness changed={changed} />); const input = focus();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(changed).not.toHaveBeenCalled();
});

it("never selects during composition, modified Enter or repeated Enter", () => {
  const changed = vi.fn(); render(<Harness changed={changed} />); const input = focus();
  fireEvent.compositionStart(input);
  fireEvent.keyDown(input, { key: "ArrowDown" }); fireEvent.keyDown(input, { key: "Enter" });
  fireEvent.keyDown(input, { key: "Escape" }); expect(screen.queryByRole("listbox")).not.toBeNull();
  fireEvent.compositionEnd(input);
  fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
  fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
  fireEvent.keyDown(input, { key: "Enter", metaKey: true });
  fireEvent.keyDown(input, { key: "Enter", repeat: true });
  expect(changed).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: "Escape" }); expect(screen.queryByRole("listbox")).toBeNull();
});

it("closes on focus leaving, disables selection and does not reopen after busy clears", () => {
  const changed = vi.fn(), view = render(<Harness changed={changed} />); const input = focus();
  fireEvent.blur(input, { relatedTarget: screen.getByRole("textbox", { name: "需求" }) });
  expect(screen.queryByRole("listbox")).toBeNull();
  focus(); view.rerender(<Harness changed={changed} disabled />);
  expect(screen.queryByRole("listbox")).toBeNull();
  view.rerender(<Harness changed={changed} />); expect(screen.queryByRole("listbox")).toBeNull();
  expect(changed).not.toHaveBeenCalled();
});

it("resets the open selection when changing task or adapter scope", () => {
  const view = render(<Harness scope="codex" />); focus();
  view.rerender(<Harness scope="claude" />);
  expect(screen.queryByRole("listbox")).toBeNull();
  expect((screen.getByRole("combobox") as HTMLInputElement).value).toBe("codex-fast");
});

const largeCatalog = Array.from({ length: 200 }, (_, index) => ({ id: `model-${index}`, label: `模型 ${index}` }));

it("keeps the combined picker open to adjust parameters after choosing a model", () => {
  const changed = vi.fn();
  function Combined() {
    const [value, setValue] = useState("codex-fast");
    return <div className="kb-run-form"><ModelPicker label="模型" value={value} models={models} keepOpenOnSelect
      change={next => { changed(next); setValue(next); }}>
      <label>强度<select aria-label="组合强度"><option>low</option><option>high</option></select></label>
    </ModelPicker><textarea data-kb-composer aria-label="需求" defaultValue="未发送草稿" /></div>;
  }
  render(<Combined />); const input = focus();
  fireEvent.change(input, { target: { value: "深入" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(changed).toHaveBeenCalledExactlyOnceWith("codex-deep");
  expect(screen.getByRole("listbox")).toBeTruthy();
  expect((input as HTMLInputElement).value).toBe("codex-deep");
  const strength = screen.getByRole("combobox", { name: "组合强度" });
  strength.focus();
  expect(screen.getByRole("listbox")).toBeTruthy();
  fireEvent.change(strength, { target: { value: "high" } });
  fireEvent.keyDown(strength, { key: "Enter" });
  expect(screen.getByRole("listbox")).toBeTruthy();
  fireEvent.keyDown(strength, { key: "Escape" });
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "需求" }));
  expect((document.activeElement as HTMLTextAreaElement).value).toBe("未发送草稿");
});

it("keeps parameter keys local and completes the combined picker explicitly", () => {
  const changed = vi.fn(), bubbled = vi.fn();
  render(<div className="kb-run-form" onKeyDown={bubbled}><ModelPicker label="模型" value="codex-fast" models={models} change={changed} keepOpenOnSelect>
    <select aria-label="组合强度"><option>low</option><option>high</option></select>
  </ModelPicker><textarea data-kb-composer aria-label="需求" /></div>);
  const input = focus(), strength = screen.getByRole("combobox", { name: "组合强度" });
  const active = input.getAttribute("aria-activedescendant");
  strength.focus();
  fireEvent.keyDown(strength, { key: "ArrowDown" });
  expect(input.getAttribute("aria-activedescendant")).toBe(active);
  fireEvent.keyDown(strength, { key: "Escape", ctrlKey: true });
  fireEvent.keyDown(strength, { key: "Escape", keyCode: 229 });
  expect(screen.getByRole("listbox")).toBeTruthy();
  bubbled.mockClear();
  fireEvent.keyDown(strength, { key: "Escape" });
  expect(bubbled).not.toHaveBeenCalled();
  focus(); fireEvent.click(screen.getByRole("button", { name: "完成模型设置" }));
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(changed).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "需求" }));
});

it("opens a large catalog around the selected model without rendering the whole list", () => {
  const changed = vi.fn();
  render(<ModelPicker label="模型" value="model-198" models={largeCatalog} change={changed} allowCustom={false} />);
  const input = focus();
  expect(screen.getAllByRole("option").length).toBeLessThanOrEqual(40);
  const selected = document.getElementById(input.getAttribute("aria-activedescendant")!);
  expect(selected?.textContent).toContain("model-198");
  expect(selected?.getAttribute("aria-posinset")).toBe("200");
  expect(selected?.getAttribute("aria-setsize")).toBe("201");
  fireEvent.keyDown(input, { key: "ArrowDown" });
  fireEvent.keyDown(input, { key: "ArrowDown" });
  expect(document.getElementById(input.getAttribute("aria-activedescendant")!)?.textContent).toBe("沿用 CLI 配置");
  expect(screen.getAllByRole("option").length).toBeLessThanOrEqual(40);
  expect(changed).not.toHaveBeenCalled();
});

it("navigates catalog pages with keys or buttons without changing the chosen model", () => {
  const changed = vi.fn();
  render(<ModelPicker label="模型" value="" models={largeCatalog} change={changed} allowCustom={false} />);
  const input = focus();
  fireEvent.keyDown(input, { key: "PageDown" });
  expect(document.getElementById(input.getAttribute("aria-activedescendant")!)?.textContent).toContain("model-39");
  fireEvent.click(screen.getByRole("button", { name: "下一页模型" }));
  expect(document.getElementById(input.getAttribute("aria-activedescendant")!)?.textContent).toContain("model-79");
  fireEvent.keyDown(input, { key: "PageUp" });
  expect(document.getElementById(input.getAttribute("aria-activedescendant")!)?.textContent).toContain("model-39");
  fireEvent.keyDown(input, { key: "End" });
  expect(document.getElementById(input.getAttribute("aria-activedescendant")!)?.textContent).toContain("model-199");
  expect(screen.getAllByRole("option").length).toBeLessThanOrEqual(40);
  fireEvent.keyDown(input, { key: "Home" });
  expect(document.getElementById(input.getAttribute("aria-activedescendant")!)?.textContent).toBe("沿用 CLI 配置");
  expect(changed).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: "PageDown" });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(changed).toHaveBeenCalledExactlyOnceWith("model-39");
});

it("searches the complete catalog from any page and preserves text navigation and IME", () => {
  const changed = vi.fn();
  render(<ModelPicker label="模型" value="model-198" models={largeCatalog} change={changed} allowCustom={false} />);
  const input = focus();
  fireEvent.change(input, { target: { value: "model-165" } });
  expect(screen.getAllByRole("option")).toHaveLength(1);
  const before = input.getAttribute("aria-activedescendant");
  fireEvent.keyDown(input, { key: "PageDown", ctrlKey: true });
  fireEvent.compositionStart(input);
  fireEvent.keyDown(input, { key: "PageDown" });
  fireEvent.compositionEnd(input);
  expect(input.getAttribute("aria-activedescendant")).toBe(before);
  const end = new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true });
  fireEvent(input, end);
  expect(end.defaultPrevented).toBe(false);
  expect(changed).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(changed).toHaveBeenCalledExactlyOnceWith("model-165");
});

it("preserves a filter when paging with the keyboard-focused footer", () => {
  render(<ModelPicker label="模型" value="" models={largeCatalog} change={vi.fn()} allowCustom={false} />);
  const input = focus();
  fireEvent.change(input, { target: { value: "model-1" } });
  const next = screen.getByRole("button", { name: "下一页模型" });
  next.focus();
  fireEvent.click(next);
  expect(document.activeElement).toBe(input);
  expect((input as HTMLInputElement).value).toBe("model-1");
  expect(document.getElementById(input.getAttribute("aria-activedescendant")!)?.getAttribute("aria-posinset")).toBe("41");
});
