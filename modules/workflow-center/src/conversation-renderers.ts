// Shared import paths keep intent preparation and React.lazy on the same module.
let markdown: typeof import("./ConversationMarkdown") | undefined;
let streaming: typeof import("./StreamingMarkdown") | undefined;
export const loadConversationMarkdown = () => import("./ConversationMarkdown").then(module => (markdown = module));
export const loadStreamingMarkdown = () => import("./StreamingMarkdown").then(module => (streaming = module));
export const preparedConversationMarkdown = () => markdown?.ConversationMarkdown;
export const preparedStreamingMarkdown = () => streaming?.default;
