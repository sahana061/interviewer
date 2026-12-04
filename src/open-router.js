const store = require("./store");
const fs = require("fs");

class ChatSession {
  constructor() {
    this.messages = [];
    this.activeController = null;
  }

  reset() {
    this.abort();
    this.messages = [];
  }

  abort() {
    if (this.activeController) {
      this.activeController.abort();
      this.activeController = null;
    }
  }

  fetchOpenRouter(options) {
    const responsePromise = fetch("https://openrouter.ai/api/v1/chat/completions", {
      ...options,
      headers: {
        "Authorization": `Bearer ${options.apiKey}`,
        "Content-Type": "application/json",
        "HTTP-Referer": "https://github.com/sahana061/interviewer",
        "X-Title": "Cluely Overlay"
      }
    });
    return responsePromise;
  }

  dropUnanswered(userTurn) {
    const i = this.messages.indexOf(userTurn);
    if (i !== -1 && this.messages[i + 1]?.role !== "assistant") this.messages.splice(i, 1);
  }

  async send({ text, image, pdf }, onDelta) {
    const key = store.get("apiKey") || process.env.ANTHROPIC_API_KEY || "";
    if (!key) throw new Error("No API key.");

    // 1. Build content array
    const content = [];
    if (image) {
      const prefix = image.mediaType === "image/jpeg" ? "data:image/jpeg;base64," : "data:image/png;base64,";
      content.push({ type: "image_url", image_url: { url: prefix + image.data } });
    }
    
    let textToSend = text;
    if (pdf && !textToSend) {
      textToSend = `PDF context: ${pdf.name}`;
    }

    if (textToSend || image) {
      content.push({ 
        type: "text", 
        text: textToSend?.trim() || (image ? "Analyze screenshot" : "Proceed.") 
      });
    }

    const currentTurn = { role: "user", content: content.length > 1 ? content : content[0].text } ;
    this.messages.push(currentTurn);

    // 2. Format History for OpenRouter
    const openAI_messages = [];
    
    const systemPrompt = store.get("systemPrompt");
    const notes = (store.get("notes") || "").trim();
    if (systemPrompt) {
      let sysMsg = systemPrompt;
      if (notes) sysMsg += `\nNotes:\n${notes}`;
      openAI_messages.push({ role: "system", content: sysMsg });
    }

    // Map existing history (convert Assistant content to string if it's an array)
    this.messages.forEach(msg => {
      if (msg.role === "assistant") {
         // Extract just the text from Assistant content for OpenRouter
         let txt = "";
         if (Array.isArray(msg.content)) {
            msg.content.forEach(c => { if(c.type === "text") txt += c.text; });
         } else if (typeof msg.content === "string") {
            txt = msg.content;
         }
         openAI_messages.push({ role: "assistant", content: txt });
      } else {
         // User messages can be string or array (for images)
         openAI_messages.push(msg);
      }
    });
    
    // Add current turn (ensure format is correct)
    if (Array.isArray(currentTurn.content)) {
       openAI_messages.push({ role: "user", content: currentTurn.content });
    } else {
       openAI_messages.push({ role: "user", content: currentTurn.content });
    }

    const model = store.get("model") || "qwen/Qwen2.5-72B-Instruct";
    const controller = new AbortController();
    this.activeController = controller;

    let reply = "";
    try {
      const response = await this.fetchOpenRouter({
        method: "POST",
        body: JSON.stringify({
          model: model,
          messages: openAI_messages,
          stream: true,
          temperature: 0.7
        }),
        signal: controller.signal,
        apiKey: key
      });

      if (!response.ok) {
        const errText = await response.text();
        // 🚀 Write error to file for you to read!
        fs.appendFileSync("./request-error.log", `[${new Date().toISOString()}] ${response.status} Error:\n${errText}\n\n`);
        throw new Error(`OpenRouter ${response.status}: Check ./request-error.log`);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      
      while(true) {
        const { value, done } = await reader.read();
        if (done) break;
        const chunk = decoder.decode(value, { stream: true });
        const lines = chunk.split("\n");
        for (const line of lines) {
          if (line.startsWith("data: ")) {
            try {
              const data = JSON.parse(line.substring(6));
              if (data.choices?.[0]?.delta?.content) {
                reply += data.choices[0].delta.content;
                onDelta(data.choices[0].delta.content);
              }
            } catch {}
          }
        }
      }

      this.messages.push({ role: "assistant", content: [[{ type: "text", text: reply }]] });
      while (this.messages.length > 20) this.messages.shift();
      return reply;

    } catch (err) {
      this.dropUnanswered(currentTurn);
      throw err;
    }
  }
}

module.exports = { ChatSession, describeError: (e) => e.message };
