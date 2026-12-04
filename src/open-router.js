// OpenRouter integration: keeps conversation history and streams replies.
// Uses native fetch, no external SDKs required.
const store = require("./store");

const MAX_TURNS = 40; 
const MAX_STREAM_ATTEMPTS = 3;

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

  // Helper to fetch OpenRouter API
  async fetchOpenRouter(options) {
    const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      ...options,
      headers: {
        "Authorization": `Bearer ${options.apiKey}`,
        "Content-Type": "application/json",
        "HTTP-Referer": "https://github.com/sahana061/interviewer", // OpenRouter requires this
        "X-Title": "Cluely"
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
    if (!key) {
      throw new Error("No API key. Settings: Paste your OpenRouter key (sk-or-...).");
    }

    // 1. Prepare OpenRouter Content Format (OpenAI Style)
    const content = [];
    
    // Handle Image
    if (image) {
      const prefix = image.mediaType === "image/jpeg" ? "data:image/jpeg;base64," : "data:image/png;base64,";
      content.push({
        type: "image_url",
        image_url: { url: prefix + image.data }
      });
    }

    // Handle Text/PDF (PDF support depends on the specific model; if model fails, it throws)
    let userText = text;
    if (pdf && !userText) {
      // Simple fallback for PDF: try to pass as text if OCR not available
      userText = "Analyze this document: " + pdf.name; 
      content.push({ type: "input_text", text: userText });
    }

    if (userText || (content.length === 0 && image)) {
      content.push({
        type: "text",
        text: userText && userText.trim() 
          ? userText 
          : (image ? "Analyze my screen." : "Proceed.")
      });
    }

    // 2. Format Message History for OpenRouter
    const openAI_messages = [];
    const systemPrompt = store.get("systemPrompt");
    const notes = (store.get("notes") || "").trim();

    // System Message
    if (systemPrompt) {
      let sysMsg = systemPrompt;
      if (notes) sysMsg += `\n\nNotes about me:\n${notes}`;
      openAI_messages.push({ role: "system", content: sysMsg });
    }

    // Convert existing Anthropic messages to OpenAI messages
    this.messages.forEach(msg => {
      // Handle image/text arrays
      let c = msg.content;
      if (typeof c === 'string') c = [{ type: "text", text: c }];
      else {
        // Map Anthropic "document"/"image" to OpenRouter "input_text"/"image_url"
        const mappedContent = [];
        // Basic mapping - PDFs might need special handling depending on model
        c.forEach(item => {
          if(item.type === 'text') {
            mappedContent.push({ type: "text", text: item.text });
          } else if (item.type === 'image') {
            mappedContent.push({ type: "image_url", image_url: { url: item.source.data } }); // Simplified
          }
          // PDFs are often tricky in generic OpenRouter API
        });
        // Fallback: if mapping fails, send as simple text
        openAI_messages.push({ role: msg.role, content: mappedContent.length ? mappedContent : "Previous message content." });
      }
    });

    // Push current turn
    const currentTurn = { role: "user", content };
    openAI_messages.push(currentTurn);

    // 3. Setup Request
    const model = store.get("model") || "qwen/Qwen2.5-72B-Instruct"; // Default Abliterated Model
    
    // 1. Abort Controller
    const controller = new AbortController();
    this.activeController = controller;

    let reply = "";
    try {
      let errorCount = 0;
      
      // Retry Loop
      outer: while (errorCount < MAX_STREAM_ATTEMPTS) {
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
            throw new Error(`${response.status} ${response.statusText}`);
          }
          
          // Handle Stream
          const reader = response.body.getReader();
          const decoder = new TextDecoder("utf-8");
          
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            
            const chunk = decoder.decode(value, { stream: true });
            const lines = chunk.split("\n");
            
            for (const line of lines) {
              if (line.startsWith("data: ")) {
                try {
                  const data = JSON.parse(line.substring(6));
                  
                  // Error handling in stream
                  if (data.error) {
                    throw new Error(data.error.message);
                  }

                  const content = data.choices?.[0]?.delta?.content;
                  if (content) {
                    reply += content;
                    onDelta(content);
                  }
                } catch (e) {
                  // Skip malformed lines
                  continue;
                }
              }
            }
          }
          break; // Success
        } catch (err) {
          errorCount++;
          if (err.name === 'AbortError') throw err;
          if (errorCount >= MAX_STREAM_ATTEMPTS) throw err;
          await new Promise(r => setTimeout(r, 1000 * errorCount));
        }
      }

      // Save history
      const assistantTurn = { role: "assistant", content: [{ type: "text", text: reply }] };
      this.messages.push(assistantTurn);
      
      // Trim history
      while (this.messages.length > MAX_TURNS) this.messages.shift();

      return reply;

    } catch (err) {
      this.dropUnanswered({ role: "user", content });
      if (err.name !== 'AbortError') throw err;
      return reply;
    } finally {
      if (this.activeController === controller) this.activeController = null;
    }
  }
}

/** Convert errors into short human messages */
function describeError(err) {
  if (err.message?.includes("401")) return "Invalid API key. Check settings.";
  if (err.message?.includes("429")) return "Rate limited. OpenRouter says: " + err.message;
  if (err.message?.includes("404")) return `Model not found: ${store.get("model")}`;
  if (err.name === 'NetworkError' || err.cause?.code === 'ECONNRESET') return "Network error. Check internet.";
  return err?.message || "Unknown API error";
}

module.exports = { ChatSession, describeError };
