const store = require("./store");

class ChatSession {
  constructor() {
    this.messages = []; // Stores Anthropic-style history internally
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

  async fetchOpenRouter(options) {
    console.log("📡 Sending request to OpenRouter for:", options.model);
    // Uncomment below to see the full payload in the terminal if 400 persists
    // console.log("Payload:", JSON.stringify(JSON.parse(options.body))); 
    
    const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      ...options,
      headers: {
        "Authorization": `Bearer ${options.apiKey}`,
        "Content-Type": "application/json",
        "HTTP-Referer": "https://github.com/sahana061/interviewer",
        "X-Title": "Cluely Overlay"
      }
    });
    return response;
  }

  dropUnanswered(userTurn) {
    const i = this.messages.indexOf(userTurn);
    if (i !== -1 && this.messages[i + 1]?.role !== "assistant") this.messages.splice(i, 1);
  }

  async send({ text, image, pdf }, onDelta) {
    const key = store.get("apiKey") || process.env.ANTHROPIC_API_KEY || "";
    if (!key) throw new Error("No API key found.");

    // 1. Build current user message content
    const content = [];
    if (image) {
      const prefix = image.mediaType === "image/jpeg" ? "data:image/jpeg;base64," : "data:image/png;base64,";
      content.push({ type: "image_url", image_url: { url: prefix + image.data } });
    }
    
    let textToSend = text;
    if (pdf && !textToSend) {
      // Handle PDF: Since OpenRouter models vary, we treat PDF content as the text itself for now
      // If the app passes binary PDF data here, it might break. 
      // Assuming app passes base64 text if possible or just name.
      textToSend = `PDF Context: ${pdf.name || "Document"}`;
    }

    if (textToSend || image) {
      content.push({
        type: "text",
        text: textToSend?.trim().replace(/\n/g, " ") || (image ? "Analyze screenshot." : "Proceed.")
      });
    }

    const currentTurn = { role: "user", content: content.length > 1 || textToSend ? content : [{type: "text", text: content[0]?.text}] };
    this.messages.push(currentTurn);

    // 2. Build OpenRouter Message Array
    // OpenRouter (OpenAI API) prefers assistant content to be a STRING, not an array
    const openAI_messages = [];
    
    const systemPrompt = store.get("systemPrompt");
    const notes = (store.get("notes") || "").trim();
    if (systemPrompt) {
      let sysMsg = systemPrompt;
      if (notes) sysMsg += `\n\nNotes:\n${notes}`;
      openAI_messages.push({ role: "system", content: sysMsg });
    }

    // Convert history
    this.messages.forEach(msg => {
      // If we are sending to OpenRouter, Assistant history should usually be just the text string
      if (msg.role === "assistant") {
        // Extract text from Anthropic-style content array if needed
        let replyText = "";
        if (Array.isArray(msg.content)) {
          msg.content.forEach((c) => {
            if (c.type === "text") replyText += (c.text && Array.isArray(c.text) ? c.text.join("") : c.text);
          });
        } else if (typeof msg.content === "string") {
          replyText = msg.content;
        }
        openAI_messages.push({ role: "assistant", content: replyText });
      } else {
        // User turn: can be array (for images) or string
        openAI_messages.push(msg); // Send original structure
      }
    });

    const model = store.get("model") || "qwen/Qwen2.5-72B-Instruct";
    const controller = new AbortController();
    this.activeController = controller;

    let reply = "";
    try {
      const response = await this.fetchOpenRouter({
        method: "POST",
        body: JSON.stringify({
          model,
          messages: openAI_messages.filter(m => m.content !== ""), // Filter empty
          stream: true,
          temperature: 0.7
        }),
        signal: controller.signal,
        apiKey: key
      });

      if (!response.ok) {
        const errText = await response.text();
        console.error(`⚠️ OpenRouter Status: ${response.status}`, errText);
        throw new Error(`OpenRouter ${response.status}: ${errText}`);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const chunk = decoder.decode(value, { stream: true });
        const lines = chunk.split("\n");
        for (const line of lines) {
          if (line.startsWith("data: ")) {
            try {
              const data = JSON.parse(line.substring(6));
              if (data.choices?.[0]?.delta?.content) {
                const c = data.choices[0].delta.content;
                reply += c;
                onDelta(c);
              }
            } catch (e) { /* ignore parse errors */ }
          }
        }
      }

      this.messages.push({ role: "assistant", content: [{ type: "text", text: reply }] });
      while (this.messages.length > 40) this.messages.shift();
      return reply;

    } catch (err) {
      this.dropUnanswered(currentTurn);
      throw err;
    }
  }
}

module.exports = { ChatSession, describeError: (e) => e.message };
