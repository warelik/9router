// Content-block "type" discriminators — fixed per format. Pure data (no logic).

// OpenAI chat content blocks + tool_call wrapper.
export const OPENAI_BLOCK = {
  TEXT: "text",
  IMAGE_URL: "image_url",
  IMAGE: "image",
  INPUT_AUDIO: "input_audio",
  AUDIO_URL: "audio_url",
  FILE: "file",
  FUNCTION: "function",
};

// CommandCode native content blocks.
export const COMMANDCODE_BLOCK = {
  TOOL_CALL: "tool-call",
  TOOL_RESULT: "tool-result",
};

// Claude content blocks.
export const CLAUDE_BLOCK = {
  TEXT: "text",
  IMAGE: "image",
  DOCUMENT: "document",
  TOOL_USE: "tool_use",
  TOOL_RESULT: "tool_result",
  TOOL_REFERENCE: "tool_reference",
  CONTAINER_UPLOAD: "container_upload",
  THINKING: "thinking",
  REDACTED_THINKING: "redacted_thinking",
  SERVER_TOOL_USE: "server_tool_use",
  WEB_SEARCH_TOOL_RESULT: "web_search_tool_result",
};

// OpenAI Responses API item types and observed collaboration compatibility types.
export const RESPONSES_ITEM = {
  MESSAGE: "message",
  AGENT_MESSAGE: "agent_message",
  FUNCTION_CALL: "function_call",
  FUNCTION_CALL_OUTPUT: "function_call_output",
  CUSTOM_TOOL_CALL: "custom_tool_call",
  CUSTOM_TOOL_CALL_OUTPUT: "custom_tool_call_output",
  WEB_SEARCH_CALL: "web_search_call",
  ADDITIONAL_TOOLS: "additional_tools",
  COMPACTION: "compaction",
  COMPACTION_TRIGGER: "compaction_trigger",
  REASONING: "reasoning",
  OUTPUT_TEXT: "output_text",
  INPUT_TEXT: "input_text",
  ENCRYPTED_CONTENT: "encrypted_content",
  INPUT_IMAGE: "input_image",
  INPUT_FILE: "input_file",
  SUMMARY_TEXT: "summary_text",
};

// OpenAI Responses tool declaration and tool-choice discriminator types.
export const RESPONSES_TOOL = {
  NAMESPACE: "namespace",
  FUNCTION: "function",
  CUSTOM: "custom",
  WEB_SEARCH: "web_search",
  ALLOWED_TOOLS: "allowed_tools",
};

// OpenAI client-facing tool_choice selectors.
export const OPENAI_TOOL_CHOICE_AUTO = "auto";
export const OPENAI_TOOL_CHOICE_NONE = "none";
export const OPENAI_TOOL_CHOICE_REQUIRED = "required";

// Gemini function-calling modes.
export const GEMINI_FUNCTION_CALLING_MODE_AUTO = "AUTO";
export const GEMINI_FUNCTION_CALLING_MODE_NONE = "NONE";
export const GEMINI_FUNCTION_CALLING_MODE_ANY = "ANY";
export const GEMINI_FUNCTION_CALLING_MODE_VALIDATED = "VALIDATED";

// Valid OpenAI block types (used by filterToOpenAIFormat).
export const VALID_OPENAI_CONTENT_TYPES = [
  OPENAI_BLOCK.TEXT, OPENAI_BLOCK.IMAGE_URL, OPENAI_BLOCK.IMAGE, OPENAI_BLOCK.INPUT_AUDIO, OPENAI_BLOCK.AUDIO_URL, OPENAI_BLOCK.FILE,
];
export const VALID_OPENAI_MESSAGE_TYPES = [
  OPENAI_BLOCK.TEXT, OPENAI_BLOCK.IMAGE_URL, OPENAI_BLOCK.IMAGE, "tool_calls", CLAUDE_BLOCK.TOOL_RESULT,
];
