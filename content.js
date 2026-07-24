// Content Script for Job Application Auto-Filler

if (!window.__autofillContentScriptLoaded) {
  window.__autofillContentScriptLoaded = true;
  initContentScript();
}

function initContentScript() {
  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === "ping") {
      sendResponse({ status: "ok" });
      return true;
    }

    if (request.action === "extractQuestions") {
      try {
        const questions = fetchFormText();
        sendResponse({ questions });
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error);
        console.error("Error extracting form text:", error);
        sendResponse({ questions: [], error: errMsg });
      }
      return true;
    }

    if (request.action === "fill") {
      try {
        const result = fillResponse(request.answers);
        sendResponse(result);
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error);
        console.error("Error filling response:", error);
        sendResponse({ status: "error", error: errMsg, filledCount: 0 });
      }
      return true;
    }

    return false;
  });
}

const SKIPPED_INPUT_TYPES = new Set([
  "hidden",
  "submit",
  "button",
  "reset",
  "image",
  "file",
]);

/**
 * Collects form controls from the document, including shadow DOM roots.
 */
function collectFormElements(root = document) {
  const elements = [];
  const selector = "input, textarea, select";

  function walk(node) {
    if (!node) return;
    if (node.querySelectorAll) {
      elements.push(...node.querySelectorAll(selector));
    }
    if (node.querySelectorAll) {
      node.querySelectorAll("*").forEach((el) => {
        if (el.shadowRoot) {
          walk(el.shadowRoot);
        }
      });
    }
  }

  walk(root);
  return elements;
}

/**
 * Scans page for input, textarea, and select elements, generating stable IDs and extracting labels.
 */
function fetchFormText() {
  const elements = collectFormElements();
  const fieldData = [];
  const seenGroupKeys = new Set();
  let indexCounter = 0;

  elements.forEach((el) => {
    const type = (el.type || el.tagName).toLowerCase();

    if (SKIPPED_INPUT_TYPES.has(type)) {
      return;
    }

    if (el.disabled || el.readOnly) {
      return;
    }

    if (type === "radio" || type === "checkbox") {
      const groupKey = getGroupKey(el);
      if (seenGroupKeys.has(groupKey)) {
        return;
      }
      seenGroupKeys.add(groupKey);

      const groupElements = getGroupedElements(el);
      const fieldId = resolveFieldId(el, indexCounter, (next) => {
        indexCounter = next;
      });
      const options = groupElements.map((member) => ({
        value: member.value,
        label: getOptionLabel(member),
      }));

      fieldData.push({
        id: fieldId,
        label: findLabelForElement(el, fieldId) || fieldId,
        type,
        options,
      });
      return;
    }

    const fieldId = resolveFieldId(el, indexCounter, (next) => {
      indexCounter = next;
    });
    const labelText = findLabelForElement(el, fieldId);

    let options = [];
    if (el.tagName.toLowerCase() === "select") {
      options = Array.from(el.options).map((opt) => ({
        value: opt.value,
        label: opt.text.trim() || opt.value,
      }));
    }

    fieldData.push({
      id: fieldId,
      label: labelText || fieldId,
      type,
      placeholder: el.placeholder || "",
      options,
      multiple: type === "select-multiple" || undefined,
    });
  });

  return fieldData;
}

function getGroupKey(el) {
  if (el.name) {
    return `${el.type || el.tagName}:${el.name}`;
  }
  return resolveFieldId(el, 0, () => {});
}

function getGroupedElements(el) {
  const type = (el.type || "").toLowerCase();
  if (el.name) {
    return collectFormElements().filter(
      (candidate) =>
        (candidate.type || "").toLowerCase() === type &&
        candidate.name === el.name &&
        !candidate.disabled
    );
  }
  return [el];
}

function resolveFieldId(el, indexCounter, setCounter) {
  if (el.id) {
    return el.id;
  }

  const existingAutofillId = el.getAttribute("data-autofill-id");
  if (existingAutofillId) {
    return existingAutofillId;
  }

  if (el.name) {
    return el.name;
  }

  const fieldId = `autofill_field_${indexCounter + 1}`;
  setCounter(indexCounter + 1);
  el.setAttribute("data-autofill-id", fieldId);
  return fieldId;
}

function getOptionLabel(el) {
  const explicitLabel = el.id
    ? queryInAllRoots(`label[for="${CSS.escape(el.id)}"]`)[0]
    : null;
  if (explicitLabel?.textContent?.trim()) {
    return explicitLabel.textContent.trim();
  }

  const parentLabel = el.closest("label");
  if (parentLabel) {
    const clone = parentLabel.cloneNode(true);
    clone.querySelectorAll("input, textarea, select").forEach((node) => node.remove());
    if (clone.textContent?.trim()) {
      return clone.textContent.trim();
    }
  }

  if (el.getAttribute("aria-label")?.trim()) {
    return el.getAttribute("aria-label").trim();
  }

  return el.value || el.name || "option";
}

/**
 * Locates label text for a given form element using multiple strategies.
 */
function findLabelForElement(el, fieldId) {
  if (el.id) {
    const explicitLabel = queryInAllRoots(`label[for="${CSS.escape(el.id)}"]`)[0];
    if (explicitLabel?.textContent?.trim()) {
      return explicitLabel.textContent.trim();
    }
  }

  const parentLabel = el.closest("label");
  if (parentLabel) {
    const clone = parentLabel.cloneNode(true);
    clone.querySelectorAll("input, textarea, select").forEach((node) => node.remove());
    if (clone.textContent?.trim()) {
      return clone.textContent.trim();
    }
  }

  const ariaLabel = el.getAttribute("aria-label");
  if (ariaLabel?.trim()) {
    return ariaLabel.trim();
  }

  const ariaLabelledBy = el.getAttribute("aria-labelledby");
  if (ariaLabelledBy) {
    const labelledEl = document.getElementById(ariaLabelledBy);
    if (labelledEl?.textContent?.trim()) {
      return labelledEl.textContent.trim();
    }
  }

  const legend = el.closest("fieldset")?.querySelector("legend");
  if (legend?.textContent?.trim()) {
    return legend.textContent.trim();
  }

  if (el.placeholder?.trim()) {
    return el.placeholder.trim();
  }

  if (el.name?.trim()) {
    return el.name.trim();
  }

  return "";
}

/**
 * Fills form elements with generated answers safely, triggering framework events.
 */
function fillResponse(answers) {
  if (!answers) {
    return { status: "error", error: "No answers provided.", filledCount: 0 };
  }

  let entries = [];
  if (Array.isArray(answers)) {
    entries = answers;
  } else if (typeof answers === "object") {
    entries = Object.entries(answers).map(([id, value]) => ({ id, value }));
  }

  let filledCount = 0;
  let attemptedCount = 0;

  entries.forEach((entry) => {
    if (!entry || !entry.id || entry.value === undefined || entry.value === null) {
      return;
    }

    attemptedCount++;
    const filled = fillSingleField(entry.id, entry.value);
    if (filled) {
      filledCount++;
    }
  });

  if (filledCount === 0) {
    return {
      status: "error",
      error: attemptedCount > 0
        ? "Could not match AI answers to any form fields on this page."
        : "No valid answers were returned by the AI.",
      filledCount: 0,
    };
  }

  return {
    status: "success",
    filledCount,
    partial: filledCount < attemptedCount,
  };
}

function fillSingleField(fieldId, rawValue) {
  const strVal = String(rawValue).trim();
  const target = findElementByFieldId(fieldId);

  if (!target) {
    console.warn(`[Auto-Fill] No input element found for id/name: ${fieldId}`);
    return false;
  }

  const tagName = target.tagName.toLowerCase();
  const type = (target.type || "").toLowerCase();

  if (type === "radio") {
    return fillRadioGroup(fieldId, target, strVal);
  }

  if (type === "checkbox") {
    return fillCheckboxField(fieldId, target, strVal);
  }

  if (tagName === "select") {
    return fillSelectField(target, strVal);
  }

  setNativeValue(target, strVal);
  dispatchReactivityEvents(target);
  return true;
}

function queryInAllRoots(selector) {
  const results = [];

  function walk(root) {
    if (!root?.querySelectorAll) return;
    results.push(...root.querySelectorAll(selector));
    root.querySelectorAll("*").forEach((el) => {
      if (el.shadowRoot) {
        walk(el.shadowRoot);
      }
    });
  }

  walk(document);
  return results;
}

function findElementByFieldId(fieldId) {
  const byId =
    document.getElementById(fieldId) ||
    queryInAllRoots(`[id="${CSS.escape(fieldId)}"]`)[0];
  if (byId) return byId;

  const byAutofillId = queryInAllRoots(`[data-autofill-id="${CSS.escape(fieldId)}"]`)[0];
  if (byAutofillId) return byAutofillId;

  return queryInAllRoots(`[name="${CSS.escape(fieldId)}"]`)[0] || null;
}

function fillRadioGroup(fieldId, target, strVal) {
  const groupMembers = target.name
    ? collectFormElements().filter(
        (el) => (el.type || "").toLowerCase() === "radio" && el.name === target.name
      )
    : [target];

  const normalizedAnswer = strVal.trim().toLowerCase();
  if (!normalizedAnswer) return false;

  // 1. Exact match on value or label
  let match = groupMembers.find((radio) => {
    const value = radio.value.trim().toLowerCase();
    const label = getOptionLabel(radio).trim().toLowerCase();
    return value === normalizedAnswer || label === normalizedAnswer;
  });

  // 2. Cleaned match (alphanumeric comparison)
  if (!match) {
    const cleanAnswer = normalizedAnswer.replace(/[^a-z0-9]/g, "");
    if (cleanAnswer) {
      match = groupMembers.find((radio) => {
        const cleanValue = radio.value.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
        const cleanLabel = getOptionLabel(radio).trim().toLowerCase().replace(/[^a-z0-9]/g, "");
        return (cleanValue && cleanValue === cleanAnswer) || (cleanLabel && cleanLabel === cleanAnswer);
      });
    }
  }

  // 3. Fallback partial match for longer strings
  if (!match) {
    match = groupMembers.find((radio) => {
      const value = radio.value.trim().toLowerCase();
      const label = getOptionLabel(radio).trim().toLowerCase();
      return (
        (value && value.length > 2 && (normalizedAnswer.includes(value) || value.includes(normalizedAnswer))) ||
        (label && label.length > 2 && (normalizedAnswer.includes(label) || label.includes(normalizedAnswer)))
      );
    });
  }

  if (!match) {
    return false;
  }

  match.checked = true;
  dispatchReactivityEvents(match);
  return true;
}

function fillCheckboxField(fieldId, target, strVal) {
  const groupMembers = target.name
    ? collectFormElements().filter(
        (el) => (el.type || "").toLowerCase() === "checkbox" && el.name === target.name
      )
    : [target];

  if (groupMembers.length > 1) {
    const values = strVal.split(",").map((part) => part.trim().toLowerCase()).filter(Boolean);
    let matchedAny = false;

    groupMembers.forEach((checkbox) => {
      const value = checkbox.value.trim().toLowerCase();
      const label = getOptionLabel(checkbox).trim().toLowerCase();
      const cleanValue = value.replace(/[^a-z0-9]/g, "");
      const cleanLabel = label.replace(/[^a-z0-9]/g, "");

      const shouldCheck = values.some((candidate) => {
        const cleanCandidate = candidate.replace(/[^a-z0-9]/g, "");
        return (
          candidate === value ||
          candidate === label ||
          (cleanCandidate && (cleanCandidate === cleanValue || cleanCandidate === cleanLabel)) ||
          (value.length > 2 && (candidate.includes(value) || value.includes(candidate))) ||
          (label.length > 2 && (candidate.includes(label) || label.includes(candidate)))
        );
      });

      if (shouldCheck) {
        checkbox.checked = true;
        dispatchReactivityEvents(checkbox);
        matchedAny = true;
      }
    });

    return matchedAny;
  }

  target.checked = parseBooleanAnswer(strVal);
  dispatchReactivityEvents(target);
  return true;
}

function parseBooleanAnswer(value) {
  const normalized = value.trim().toLowerCase();
  if (["false", "0", "no", "off", "unchecked"].includes(normalized)) {
    return false;
  }
  if (["true", "1", "yes", "on", "checked", "y"].includes(normalized)) {
    return true;
  }
  return normalized.length > 0;
}

function fillSelectField(selectEl, strVal) {
  const normalizedAnswer = strVal.trim().toLowerCase();
  if (!normalizedAnswer) return false;

  const validOptions = Array.from(selectEl.options);

  if (selectEl.multiple) {
    const requestedValues = strVal
      .split(",")
      .map((part) => part.trim().toLowerCase())
      .filter(Boolean);

    let matchedAny = false;
    validOptions.forEach((opt) => {
      const value = opt.value.trim().toLowerCase();
      const label = opt.text.trim().toLowerCase();
      const cleanValue = value.replace(/[^a-z0-9]/g, "");
      const cleanLabel = label.replace(/[^a-z0-9]/g, "");

      const shouldSelect = requestedValues.some((candidate) => {
        const cleanCandidate = candidate.replace(/[^a-z0-9]/g, "");
        return (
          candidate === value ||
          candidate === label ||
          (cleanCandidate && (cleanCandidate === cleanValue || cleanCandidate === cleanLabel))
        );
      });

      if (shouldSelect) {
        opt.selected = true;
        matchedAny = true;
      }
    });

    if (matchedAny) {
      dispatchReactivityEvents(selectEl);
    }
    return matchedAny;
  }

  // 1. Exact match on value or label
  let matchedOpt = validOptions.find((opt) => {
    const value = opt.value.trim().toLowerCase();
    const label = opt.text.trim().toLowerCase();
    return value === normalizedAnswer || label === normalizedAnswer;
  });

  // 2. Cleaned match (alphanumeric comparison)
  if (!matchedOpt) {
    const cleanAnswer = normalizedAnswer.replace(/[^a-z0-9]/g, "");
    if (cleanAnswer) {
      matchedOpt = validOptions.find((opt) => {
        const cleanValue = opt.value.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
        const cleanLabel = opt.text.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
        return (cleanValue && cleanValue === cleanAnswer) || (cleanLabel && cleanLabel === cleanAnswer);
      });
    }
  }

  // 3. Fallback partial match for longer option strings (ignoring placeholders)
  if (!matchedOpt) {
    matchedOpt = validOptions.find((opt) => {
      const value = opt.value.trim().toLowerCase();
      const label = opt.text.trim().toLowerCase();

      // Skip empty or generic placeholders
      if (!opt.value && (!label || label.startsWith("select") || label.startsWith("choose") || label.includes("--"))) {
        return false;
      }

      return (
        (value && value.length > 2 && (normalizedAnswer.includes(value) || value.includes(normalizedAnswer))) ||
        (label && label.length > 2 && (normalizedAnswer.includes(label) || label.includes(normalizedAnswer)))
      );
    });
  }

  if (!matchedOpt) {
    return false;
  }

  setNativeValue(selectEl, matchedOpt.value);
  matchedOpt.selected = true;
  dispatchReactivityEvents(selectEl);
  return true;
}

/**
 * Sets native setter value property to bypass React/Vue property descriptor overrides.
 */
function setNativeValue(element, value) {
  const valueSetter = Object.getOwnPropertyDescriptor(element, "value")?.set;
  const prototype = Object.getPrototypeOf(element);
  const prototypeValueSetter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;

  if (prototypeValueSetter && valueSetter !== prototypeValueSetter) {
    prototypeValueSetter.call(element, value);
  } else if (valueSetter) {
    valueSetter.call(element, value);
  } else {
    element.value = value;
  }
}

/**
 * Dispatches events so SPAs register DOM state changes.
 */
function dispatchReactivityEvents(element) {
  const inputData =
    element.type === "checkbox" || element.type === "radio" ? null : element.value ?? null;

  element.dispatchEvent(
    new InputEvent("input", {
      bubbles: true,
      cancelable: true,
      inputType: "insertFromPaste",
      data: inputData,
    })
  );
  element.dispatchEvent(new Event("change", { bubbles: true }));
  element.dispatchEvent(new Event("blur", { bubbles: true }));
}
