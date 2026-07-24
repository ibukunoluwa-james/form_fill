const GEMINI_MODELS = [
  { id: "gemini-3.5-flash", label: "Gemini 3.5 Flash (recommended)" },
  { id: "gemini-3.1-flash-lite", label: "Gemini 3.1 Flash-Lite (fastest)" },
  { id: "gemini-3.6-flash", label: "Gemini 3.6 Flash (newest)" },
];

const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash";

const LEGACY_GEMINI_MODELS = new Set([
  "gemini-2.0-flash",
  "gemini-2.0-flash-lite",
  "gemini-2.5-flash",
  "gemini-2.5-flash-lite",
  "gemini-2.5-pro",
]);

const BLOCKED_URL_PREFIXES = [
  "chrome://",
  "edge://",
  "about:",
  "chrome-extension://",
  "devtools://",
  "view-source:",
  "chrome.google.com/webstore",
];

document.addEventListener("DOMContentLoaded", () => {
  chrome.storage.local.get(["apiKey", "resumeText", "geminiModel"], (localData) => {
    const restore = (data) => {
      const apiKeyInput = document.getElementById("apiKey");
      const resumeTextInput = document.getElementById("resumeText");
      const modelSelect = document.getElementById("modelSelect");
      if (data.apiKey && apiKeyInput) apiKeyInput.value = data.apiKey;
      if (data.resumeText && resumeTextInput) resumeTextInput.value = data.resumeText;
      if (modelSelect) {
        const savedModel = normalizeGeminiModel(data.geminiModel);
        modelSelect.value = savedModel;
      }
    };

    if (localData.apiKey || localData.resumeText || localData.geminiModel) {
      restore(localData);
      const normalizedModel = normalizeGeminiModel(localData.geminiModel);
      if (localData.geminiModel && localData.geminiModel !== normalizedModel) {
        chrome.storage.local.set({ geminiModel: normalizedModel });
      }
      return;
    }

    chrome.storage.sync.get(["apiKey", "resumeText"], (syncData) => {
      if (syncData.apiKey || syncData.resumeText) {
        restore(syncData);
        chrome.storage.local.set({ ...syncData, geminiModel: DEFAULT_GEMINI_MODEL });
      }
    });
  });
});

const fillBtn = document.getElementById("fillBtn");
if (fillBtn) {
  fillBtn.addEventListener("click", async () => {
    const apiKeyInput = document.getElementById("apiKey");
    const resumeTextInput = document.getElementById("resumeText");
    const modelSelect = document.getElementById("modelSelect");
    const apiKey = apiKeyInput?.value.trim() || "";
    const resumeText = resumeTextInput?.value.trim() || "";
    const geminiModel = normalizeGeminiModel(modelSelect?.value);

    if (!apiKey || !resumeText) {
      showStatus("Please enter both your Gemini API Key and Resume Text.", "error");
      return;
    }

    setLoadingState(true);
    showStatus("Scanning active page for form fields...", "info");

    try {
      await saveSettings(apiKey, resumeText, geminiModel);

      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id || isBlockedUrl(tab.url)) {
        throw new Error("Form filler cannot run on this page. Open a normal website tab first.");
      }

      await ensureContentScriptInjected(tab.id);

      const response = await sendMessageToTab(tab.id, { action: "extractQuestions" });
      if (!response?.questions?.length) {
        throw new Error(response?.error || "No fillable form inputs found on this webpage.");
      }

      showStatus(
        `Found ${response.questions.length} form field(s). Generating answers with Gemini...`,
        "info"
      );

      const { answers, modelUsed } = await callGemini(apiKey, geminiModel, response.questions, resumeText);

      if (modelUsed !== geminiModel && modelSelect) {
        modelSelect.value = modelUsed;
        await saveSettings(apiKey, resumeText, modelUsed);
      }

      showStatus("Filling form fields...", "info");
      const fillResult = await sendMessageToTab(tab.id, { action: "fill", answers });

      if (fillResult?.status === "success") {
        const count = fillResult.filledCount ?? 0;
        const suffix = fillResult.partial ? " Some fields could not be matched." : "";
        showStatus(`Success! Filled ${count} form field(s).${suffix}`, "success");
      } else {
        throw new Error(fillResult?.error || "Failed to fill form fields.");
      }
    } catch (error) {
      console.error("Auto-Filler Error:", error);
      showStatus(error instanceof Error ? error.message : "An unexpected error occurred.", "error");
    } finally {
      setLoadingState(false);
    }
  });
}

function isBlockedUrl(url) {
  if (!url) return true;
  return BLOCKED_URL_PREFIXES.some((prefix) => url.startsWith(prefix) || url.includes(prefix));
}

function saveSettings(apiKey, resumeText, geminiModel) {
  return new Promise((resolve, reject) => {
    chrome.storage.local.set({ apiKey, resumeText, geminiModel }, () => {
      if (chrome.runtime.lastError) {
        reject(new Error(`Could not save settings: ${chrome.runtime.lastError.message}`));
        return;
      }
      resolve();
    });
  });
}

async function ensureContentScriptInjected(tabId) {
  try {
    const pingResponse = await sendMessageToTab(tabId, { action: "ping" });
    if (pingResponse?.status === "ok") return;
  } catch (e) {
    // Content script is not available yet; inject it below.
  }

  await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    files: ["content.js"],
  });

  const pingResponse = await sendMessageToTab(tabId, { action: "ping" });
  if (pingResponse?.status !== "ok") {
    throw new Error("Could not connect to the page. Try refreshing the tab and running again.");
  }
}

async function sendMessageToTab(tabId, message) {
  const frames = await chrome.webNavigation.getAllFrames({ tabId });
  if (!frames?.length) {
    throw new Error("Could not inspect the active tab.");
  }

  const responses = await Promise.all(
    frames.map(
      (frame) =>
        new Promise((resolve) => {
          chrome.tabs.sendMessage(tabId, message, { frameId: frame.frameId }, (response) => {
            if (chrome.runtime.lastError) {
              resolve(null);
            } else {
              resolve(response);
            }
          });
        })
    )
  );

  const validResponses = responses.filter(Boolean);
  if (!validResponses.length) {
    throw new Error("Could not communicate with the page content script.");
  }

  if (message.action === "ping") {
    return validResponses.find((response) => response.status === "ok") || validResponses[0];
  }

  if (message.action === "extractQuestions") {
    const questions = validResponses.flatMap((response) => response.questions || []);
    const error = validResponses.find((response) => response.error)?.error;
    return { questions, error };
  }

  if (message.action === "fill") {
    const filledCount = validResponses.reduce(
      (total, response) => total + (response.filledCount || 0),
      0
    );
    const partial = validResponses.some((response) => response.partial);
    const success = validResponses.some((response) => response.status === "success");
    const error = validResponses.find((response) => response.error)?.error;

    if (success) {
      return { status: "success", filledCount, partial };
    }

    return { status: "error", error, filledCount };
  }

  return validResponses[0];
}

async function callGemini(apiKey, preferredModel, questions, resumeText) {
  const normalizedPreferred = normalizeGeminiModel(preferredModel);
  const modelsToTry = [
    normalizedPreferred,
    ...GEMINI_MODELS.map((model) => model.id).filter((id) => id !== normalizedPreferred),
  ];

  let lastError = null;

  for (const model of modelsToTry) {
    try {
      const answers = await callGeminiOnce(apiKey, model, questions, resumeText);
      return { answers, modelUsed: model };
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      if (!isModelUnavailableError(message)) {
        throw error;
      }
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error("No Gemini models are available for your API key.");
}

async function callGeminiOnce(apiKey, model, questions, resumeText) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

  const prompt = `
You are an expert job application assistant.
Below is a candidate's resume and a list of form fields/questions from a job application form.

CRITICAL INSTRUCTIONS:
1. For standard candidate details (e.g. Name, First Name, Last Name, Email, Phone, LinkedIn, GitHub, Website, Location/Address), extract accurate values directly from the candidate's resume.
2. For open-ended or custom text questions (e.g. "Why do you want to work here?", "Describe a challenge..."), draft concise, high-quality, professional first-person responses based on the candidate's skills and background.
3. FOR DROPDOWN / SELECT / RADIO / CHOICE FIELDS (any field with an "options" array):
   - DO NOT generate new text or write custom answers.
   - Decide what to pick directly from the available choices listed in the field's "options" array.
   - Return the exact "value" or "label" of the single option from the choices array that best fits the candidate.
   - Ignore placeholder options such as "Select...", "Choose...", "-- Select --", or empty string values unless no valid choice exists.
4. For multi-select fields (or checkbox groups), pick only from the provided "options" array and return a comma-separated list of exact matching option values or labels.
5. Return ONLY a valid, raw JSON object where each key matches strictly to a provided field "id", and the value is the text or option choice to fill. Example: { "field_id_1": "John Doe", "field_id_2": "Full-time" }.
6. DO NOT wrap the output in markdown fences or any conversational text.

RESUME TEXT:
${resumeText}

FORM FIELDS:
${JSON.stringify(questions, null, 2)}
`;

  const requestBody = {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      responseMimeType: "application/json",
      temperature: 0.2,
    },
  };

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body: JSON.stringify(requestBody),
  });

  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    const errMsg = errData.error?.message || `HTTP ${res.status}: ${res.statusText}`;
    throw new Error(formatGeminiError(errMsg, model));
  }

  const data = await res.json();
  const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text;

  if (!rawText) {
    throw new Error("Gemini returned an empty response. Please check your prompt or API quota.");
  }

  const cleanedJSON = rawText
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  try {
    return JSON.parse(cleanedJSON);
  } catch (err) {
    console.error("JSON Parsing Error. Raw output was:", rawText);
    throw new Error("Failed to parse AI response into valid JSON.");
  }
}

function normalizeGeminiModel(model) {
  if (!model || LEGACY_GEMINI_MODELS.has(model)) {
    return DEFAULT_GEMINI_MODEL;
  }
  return GEMINI_MODELS.some((entry) => entry.id === model) ? model : DEFAULT_GEMINI_MODEL;
}

function isModelUnavailableError(message) {
  return /no longer available|not found|does not exist|deprecated|shut down|limit:\s*0|404/i.test(
    message
  );
}

function formatGeminiError(message, model) {
  const isQuotaError = /quota|429|rate.?limit|resource exhausted/i.test(message);
  const hasZeroLimit = /limit:\s*0/i.test(message);
  const isUnavailable = isModelUnavailableError(message);

  if (isUnavailable) {
    return [
      `Gemini model "${model}" is not available for your API key.`,
      "New API keys must use Gemini 3.x models.",
      "Reload the extension, pick Gemini 3.5 Flash, or create a new key at aistudio.google.com/apikey.",
    ].join(" ");
  }

  if (isQuotaError && hasZeroLimit) {
    return [
      `Gemini rejected the request for model "${model}".`,
      "That model may be retired or your API key has no free quota for it.",
      "Try Gemini 3.1 Flash-Lite in the dropdown, reload the extension, then retry.",
    ].join(" ");
  }

  if (isQuotaError) {
    return `Gemini quota exceeded for "${model}". Wait a minute and retry, or switch to Flash-Lite.`;
  }

  return `Gemini API Error: ${message}`;
}

function showStatus(message, type = "info") {
  const statusEl = document.getElementById("status");
  if (!statusEl) return;
  statusEl.textContent = message;
  statusEl.className = type;
}

function setLoadingState(isLoading) {
  const button = document.getElementById("fillBtn");
  if (!button) return;
  button.disabled = isLoading;
  button.innerHTML = isLoading
    ? `<span class="spinner"></span> Processing...`
    : `Analyze & Auto-Fill Form`;
}
