export class OpenAIProvider {
  constructor(env) { if (!env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY_secret_missing"); this.key = env.OPENAI_API_KEY; this.model = env.OPENAI_MODEL || "gpt-4.1-mini"; }
  async complete(messages) {
    const response = await fetch("https://api.openai.com/v1/chat/completions",{method:"POST",headers:{authorization:"Bearer " + this.key,"content-type":"application/json"},body:JSON.stringify({model:this.model,messages,temperature:0.15,response_format:{type:"json_object"}})});
    if (!response.ok) throw new Error("provider_http_" + response.status + ":" + (await response.text()).slice(0,800));
    const result = await response.json();
    return result.choices?.[0]?.message?.content || "";
  }
}
