import { OpenAIProvider } from "./openai.mjs";
export function getProvider(env) { return new OpenAIProvider(env); }
