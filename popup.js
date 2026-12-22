const authView = document.getElementById("auth-view");
const appView = document.getElementById("app-view");
const statusMsg = document.getElementById("status-msg");
const itemsList = document.getElementById("items-list");
const mailPreview = document.getElementById("mail-preview");
const searchInput = document.getElementById("search-input");
const selectAllCheckbox = document.getElementById("select-all-checkbox");
const trashSelectedBtn = document.getElementById("trash-selected-btn");

const accountSelect = document.getElementById("account-select");
const setUrlBtn = document.getElementById("set-url-btn");
const switchAccountBtn = document.getElementById("switch-account-btn");
const openMailBtn = document.getElementById("open-mail-btn");

const tabCompose = document.getElementById("tab-compose");
const tabDraft = document.getElementById("tab-draft");
const mailForm = document.getElementById("mail-form");
const submitMailBtn = document.getElementById("submit-mail-btn");

const pinBtn = document.getElementById("pin-btn");
const sidepanelFields = document.getElementById("sidepanel-fields");

const SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/gmail.compose",
  "https://www.googleapis.com/auth/gmail.modify"
];

const DEFAULT_MAIL_URLS = {
  personal: "https://mail.google.com/mail/u/0/#inbox",
  work: "https://mail.google.com/mail/u/1/#inbox"
};

let activeAccount = "personal";
let composeMode = "send"; // "send" | "draft"
const selectedMessageIds = new Set();

const popupViews = chrome.extension?.getViews?.({ type: "popup" }) || [];
const isSidePanel = !popupViews.includes(window);

if (isSidePanel) {
  document.body.classList.add("is-sidepanel");
  pinBtn.classList.add("hidden");
  sidepanelFields.classList.remove("hidden");
}

let currentWindowId = null;
chrome.windows.getCurrent((win) => {
  currentWindowId = win.id;
});

pinBtn.addEventListener("click", async () => {
  if (currentWindowId !== null) {
    await chrome.sidePanel.open({ windowId: currentWindowId });
    window.close();
  }
});

function setStatus(message, isError = false) {
  statusMsg.textContent = message;
  statusMsg.classList.toggle("error", isError);
}

function getClientId() {
  return chrome.runtime.getManifest().oauth2?.client_id;
}

function updateSelectionControls() {
  const checkboxes = Array.from(itemsList.querySelectorAll('input[type="checkbox"][data-id]'));
  const count = selectedMessageIds.size;
  trashSelectedBtn.textContent = `Lixeira (${count})`;
  trashSelectedBtn.disabled = count === 0;
  selectAllCheckbox.checked = checkboxes.length > 0 && checkboxes.every((cb) => cb.checked);
  selectAllCheckbox.indeterminate = count > 0 && count < checkboxes.length;
}

async function getAccountsStore() {
  const data = await chrome.storage.local.get(["activeAccount", "accounts"]);
  return {
    activeAccount: data.activeAccount || "personal",
    accounts: data.accounts || {}
  };
}

async function saveAccountSession(accountKey, session) {
  const { accounts } = await getAccountsStore();
  accounts[accountKey] = {
    ...(accounts[accountKey] || {}),
    ...session
  };
  await chrome.storage.local.set({ activeAccount: accountKey, accounts });
}

async function clearAccountSession(accountKey) {
  const { accounts } = await getAccountsStore();
  const existing = accounts[accountKey] || {};
  const preserved = {};
  if (existing.mailUrl) preserved.mailUrl = existing.mailUrl;
  if (typeof existing.mailIndex === "number") preserved.mailIndex = existing.mailIndex;
  if (Object.keys(preserved).length) {
    accounts[accountKey] = preserved;
  } else {
    delete accounts[accountKey];
  }
  await chrome.storage.local.set({ accounts });
}

function normalizeGmailUrl(rawUrl) {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed) return "";

  if (/^\d+$/.test(trimmed)) {
    return `https://mail.google.com/mail/u/${trimmed}/#inbox`;
  }

  const parsed = new URL(trimmed);
  if (parsed.hostname !== "mail.google.com") {
    throw new Error("Use uma URL do mail.google.com ou o índice (0, 1, 2...).");
  }
  return parsed.toString();
}

function getGmailUrlForAccount(accountKey, session) {
  if (session?.mailUrl) return session.mailUrl;
  if (typeof session?.mailIndex === "number") {
    return `https://mail.google.com/mail/u/${session.mailIndex}/#inbox`;
  }
  if (DEFAULT_MAIL_URLS[accountKey]) {
    return DEFAULT_MAIL_URLS[accountKey];
  }
  if (session?.email) {
    return `https://mail.google.com/mail/u/?authuser=${encodeURIComponent(session.email)}`;
  }
  return "https://mail.google.com/mail/u/0/#inbox";
}

function parseTokenFromRedirect(redirectUrl) {
  const hashIndex = redirectUrl.indexOf("#");
  if (hashIndex === -1) return null;
  const params = new URLSearchParams(redirectUrl.slice(hashIndex + 1));
  const accessToken = params.get("access_token");
  const expiresIn = Number(params.get("expires_in") || "3600");
  if (!accessToken) return null;
  return { accessToken, expiresAt: Date.now() + expiresIn * 1000 };
}

async function authorizeAccountInteractive(accountKey) {
  const clientId = getClientId();
  if (!clientId) throw new Error("Missing oauth2.client_id in manifest.json.");

  const redirectUri = chrome.identity.getRedirectURL();
  const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("response_type", "token");
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("scope", SCOPES.join(" "));
  authUrl.searchParams.set("prompt", "consent select_account");
  authUrl.searchParams.set("include_granted_scopes", "false");

  const redirectUrl = await chrome.identity.launchWebAuthFlow({
    url: authUrl.toString(),
    interactive: true
  });

  if (!redirectUrl) throw new Error("Autorização cancelada.");
  const parsed = parseTokenFromRedirect(redirectUrl);
  if (!parsed?.accessToken) throw new Error("Não foi possível ler o token.");

  let email = "";
  try {
    const res = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
      headers: { Authorization: `Bearer ${parsed.accessToken}` }
    });
    if (res.ok) {
      const info = await res.json();
      email = info.email || "";
    }
  } catch (_) {}

  const session = { accessToken: parsed.accessToken, expiresAt: parsed.expiresAt, email };
  await saveAccountSession(accountKey, session);
  return session;
}

async function getToken(interactive = false, accountKey = activeAccount) {
  const { accounts } = await getAccountsStore();
  const session = accounts[accountKey];
  if (session?.accessToken && session.expiresAt && Date.now() < session.expiresAt - 60000) {
    return session.accessToken;
  }
  if (!interactive) return null;
  const fresh = await authorizeAccountInteractive(accountKey);
  return fresh.accessToken;
}

async function gmailFetch(url, options = {}, accountKey = activeAccount) {
  let token = await getToken(false, accountKey);
  if (!token) throw new Error("Conceda acesso para esta conta primeiro.");

  const send = (authToken) =>
    fetch(url, {
      ...options,
      headers: {
        Authorization: `Bearer ${authToken}`,
        "Content-Type": "application/json",
        ...(options.headers || {})
      }
    });

  let response = await send(token);
  if (response.status === 401) {
    await clearAccountSession(accountKey);
    token = await getToken(true, accountKey);
    response = await send(token);
  }

  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    throw new Error(err.error?.message || `Falha na requisição (${response.status})`);
  }
  return response.json();
}

function getHeader(headers = [], name) {
  return headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value || "";
}

function toBase64Url(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  bytes.forEach((b) => (bin += String.fromCharCode(b)));
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function buildRawMime({ to, cc, subject, body }) {
  const lines = [
    `To: ${to}`,
    ...(cc ? [`Cc: ${cc}`] : []),
    `Subject: =?UTF-8?B?${toBase64Url(subject)}?=`,
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="UTF-8"',
    "",
    body
  ];
  return toBase64Url(lines.join("\r\n"));
}

async function updateHeaderLabel() {
  const { accounts } = await getAccountsStore();
  const session = accounts[activeAccount];
  const label = activeAccount === "work" ? "Work Gmail" : "Personal Gmail";
  const url = getGmailUrlForAccount(activeAccount, session);
  openMailBtn.textContent = session?.email ? `${label} (${session.email})` : label;
  openMailBtn.title = `Abrir ${url}`;
}

async function loadMessages() {
  selectedMessageIds.clear();
  updateSelectionControls();
  itemsList.innerHTML = "<li>Carregando...</li>";
  mailPreview.classList.add("hidden");

  try {
    const q = encodeURIComponent(searchInput.value.trim() || "in:inbox");
    const listUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=6&q=${q}`;
    const listData = await gmailFetch(listUrl);
    const messages = listData.messages || [];

    itemsList.innerHTML = "";
    if (!messages.length) {
      itemsList.innerHTML = "<li>Nenhum e-mail encontrado.</li>";
      return;
    }

    const details = await Promise.all(
      messages.map((m) =>
        gmailFetch(
          `https://gmail.googleapis.com/gmail/v1/users/me/messages/${m.id}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date`
        )
      )
    );

    details.forEach((msg) => {
      const headers = msg.payload?.headers || [];
      const subject = getHeader(headers, "Subject") || "(Sem assunto)";
      const from = getHeader(headers, "From");
      const unread = (msg.labelIds || []).includes("UNREAD");

      const li = document.createElement("li");
      li.className = "mail-item";

      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.dataset.id = msg.id;
      checkbox.setAttribute("aria-label", `Selecionar ${subject}`);
      checkbox.addEventListener("click", (e) => e.stopPropagation());
      checkbox.addEventListener("change", () => {
        if (checkbox.checked) {
          selectedMessageIds.add(msg.id);
        } else {
          selectedMessageIds.delete(msg.id);
        }
        updateSelectionControls();
      });

      const content = document.createElement("div");
      content.className = "mail-content";
      content.innerHTML = `
        <strong>${unread ? "🔵 " : "✉️ "}${escapeHtml(subject)}</strong>
        <span class="mail-meta">${escapeHtml(from)}</span>
      `;
      content.addEventListener("click", () => {
        mailPreview.textContent = `${subject}\nDe: ${from}\n\n${msg.snippet || ""}`;
        mailPreview.classList.remove("hidden");
      });

      li.appendChild(checkbox);
      li.appendChild(content);
      itemsList.appendChild(li);
    });

    updateSelectionControls();
  } catch (err) {
    itemsList.innerHTML = "<li>Erro ao carregar e-mails.</li>";
    setStatus(err.message, true);
  }
}

async function trashSelectedMessages() {
  const ids = Array.from(selectedMessageIds);
  if (!ids.length) return;

  const confirmed = window.confirm(
    `Mover ${ids.length} e-mail(s) selecionado(s) para a lixeira?`
  );
  if (!confirmed) return;

  trashSelectedBtn.disabled = true;
  setStatus(`Movendo ${ids.length} e-mail(s) para a lixeira...`);

  try {
    await Promise.all(
      ids.map((id) =>
        gmailFetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}/trash`, {
          method: "POST"
        })
      )
    );
    setStatus(`${ids.length} e-mail(s) movido(s) para a lixeira.`);
    await loadMessages();
  } catch (err) {
    setStatus(
      `${err.message} (Se for falta de permissão, clique em Switch para reautorizar.)`,
      true
    );
    updateSelectionControls();
  }
}

function escapeHtml(text) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function showAuth() {
  appView.classList.add("hidden");
  authView.classList.remove("hidden");
}

function showApp() {
  authView.classList.add("hidden");
  appView.classList.remove("hidden");
  loadMessages();
}

async function syncAccountView() {
  accountSelect.value = activeAccount;
  await updateHeaderLabel();
  setStatus("");
  const token = await getToken(false, activeAccount);
  token ? showApp() : showAuth();
}

document.addEventListener("DOMContentLoaded", async () => {
  const store = await getAccountsStore();
  activeAccount = store.activeAccount;
  await syncAccountView();
});

selectAllCheckbox.addEventListener("change", () => {
  const checkboxes = itemsList.querySelectorAll('input[type="checkbox"][data-id]');
  selectedMessageIds.clear();
  checkboxes.forEach((cb) => {
    cb.checked = selectAllCheckbox.checked;
    if (selectAllCheckbox.checked && cb.dataset.id) {
      selectedMessageIds.add(cb.dataset.id);
    }
  });
  updateSelectionControls();
});

trashSelectedBtn.addEventListener("click", trashSelectedMessages);

accountSelect.addEventListener("change", async () => {
  activeAccount = accountSelect.value;
  await chrome.storage.local.set({ activeAccount });
  await syncAccountView();
});

setUrlBtn.addEventListener("click", async () => {
  const { accounts } = await getAccountsStore();
  const currentUrl = getGmailUrlForAccount(activeAccount, accounts[activeAccount]);
  const input = window.prompt(
    `URL ou índice do Gmail para "${activeAccount}" (ex: https://mail.google.com/mail/u/1/#inbox ou 1):`,
    currentUrl
  );
  if (input === null) return;

  try {
    const normalized = normalizeGmailUrl(input);
    await saveAccountSession(activeAccount, { mailUrl: normalized || undefined });
    await updateHeaderLabel();
    setStatus(
      normalized
        ? `URL salva para ${activeAccount}.`
        : `URL padrão restaurada para ${activeAccount}.`
    );
  } catch (err) {
    setStatus(err.message, true);
  }
});

switchAccountBtn.addEventListener("click", async () => {
  setStatus(`Abrindo seletor de conta para ${activeAccount}...`);
  try {
    await authorizeAccountInteractive(activeAccount);
    await syncAccountView();
    setStatus(`Conta ${activeAccount} conectada.`);
  } catch (err) {
    setStatus(err.message || "Troca cancelada.", true);
  }
});

document.getElementById("grant-btn").addEventListener("click", async () => {
  setStatus("Aguardando autorização...");
  try {
    const token = await getToken(true, activeAccount);
    token ? showApp() : setStatus("Autorização cancelada.", true);
  } catch (err) {
    setStatus(err.message || "Falha na autorização.", true);
  }
});

document.getElementById("refresh-btn").addEventListener("click", loadMessages);
searchInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    loadMessages();
  }
});

tabCompose.addEventListener("click", () => {
  composeMode = "send";
  tabCompose.classList.add("active");
  tabDraft.classList.remove("active");
  submitMailBtn.textContent = "Enviar e-mail";
  setStatus("");
});

tabDraft.addEventListener("click", () => {
  composeMode = "draft";
  tabDraft.classList.add("active");
  tabCompose.classList.remove("active");
  submitMailBtn.textContent = "Salvar rascunho";
  setStatus("");
});

mailForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const to = document.getElementById("mail-to").value.trim();
  const subject = document.getElementById("mail-subject").value.trim();
  const cc = document.getElementById("mail-cc")?.value.trim() || "";
  const body = document.getElementById("mail-body").value.trim();

  const raw = buildRawMime({ to, cc, subject, body });
  setStatus(composeMode === "draft" ? "Salvando rascunho..." : "Enviando e-mail...");

  try {
    if (composeMode === "draft") {
      await gmailFetch("https://gmail.googleapis.com/gmail/v1/users/me/drafts", {
        method: "POST",
        body: JSON.stringify({ message: { raw } })
      });
      setStatus("Rascunho salvo no Gmail!");
    } else {
      await gmailFetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
        method: "POST",
        body: JSON.stringify({ raw })
      });
      setStatus("E-mail enviado!");
    }
    mailForm.reset();
    loadMessages();
  } catch (err) {
    setStatus(err.message, true);
  }
});

openMailBtn.addEventListener("click", async () => {
  const { accounts } = await getAccountsStore();
  const session = accounts[activeAccount];
  const url = getGmailUrlForAccount(activeAccount, session);
  chrome.tabs.create({ url });
});