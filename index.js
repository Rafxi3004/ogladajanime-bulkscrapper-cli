const { spawn } = require("child_process");
const prompts = require("prompts");
const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { exit } = require("process");
const figlet = require("figlet");

const CONFIG_PATH = path.join(__dirname, "config.json");
const BASE_HOSTNAME = "ogladajanime.pl";
const REQUEST_TIMEOUT_MS = 20000;
const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";
const DEFAULT_CONFIG = {
  downloads_path: "./pobrane_anime",
  concurrent_downloads: 2,
  retry_attempts: 2,
  include_trailers: false,
  yt_dlp_socket_timeout_sec: 20,
  prefer_highest_quality_per_episode: false,
  fetch_stagger_ms: 500,
  progress_output_mode: "bar",
  downloader: null,
  downloader_args: "",
};

if (typeof global.nextAllowedFetchTime !== "number") {
  global.nextAllowedFetchTime = Date.now();
}
const parseCliArgs = (argv) => {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) {
      args._.push(token);
      continue;
    }

    const key = token.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      args[key] = next;
      i += 1;
    } else {
      args[key] = true;
    }
  }
  return args;
};

const printCliHelp = () => {
  console.log("\nTryb non-interactive (bez promptów):");
  console.log(
    "node index.js --non-interactive --login LOGIN --pass HASLO --anime one-piece --quality 720 --all",
  );
  console.log("\nDostępne flagi:");
  console.log("  --non-interactive           Uruchamia tryb bez promptów");
  console.log("  --login LOGIN               Login do ogladajanime");
  console.log("  --pass HASLO                Hasło do ogladajanime");
  console.log("  --anime FRAZA_LUB_SLUG      Np. one-piece lub One Piece");
  console.log("  --quality N                 Np. 1080, 720, 480; domyślnie najwyższa");
  console.log("  --all                       Pobierz wszystkie odcinki");
  console.log("  --range A-B                 Pobierz zakres, np. 1-80");
  console.log("  --episodes LISTA            Lista numerów/range, np. 1,2,5-9,20");
  console.log("  --concurrency N             Nadpisuje concurrent_downloads z config");
  console.log("  --fetch-delay-ms N          Odstęp między startami fetchy linków odcinków");
  console.log("  --include-trailers          Uwzględnia trailery");
  console.log("  --prefer-highest            Preferuj najwyższą jakość per odcinek");
  console.log("  --progress-output MODE       bar, json albo off");
  console.log("  --downloader NAME           Użyj zewnętrznego downloadera (aria2c)");
  console.log("  --downloader-args ARGS      Argumenty przekazywane do downloadera, np. '-x 16 -s 16 -k 1M'");
  console.log("  --help                      Pokazuje pomoc");
  console.log("\nMożesz też użyć zmiennych środowiskowych:");
  console.log("  OGLADAJANIME_LOGIN, OGLADAJANIME_PASS");
};

class UserCancelledError extends Error {
  constructor(message = "Operacja anulowana przez użytkownika.") {
    super(message);
    this.name = "UserCancelledError";
  }
}

const loadConfig = () => {
  if (!fs.existsSync(CONFIG_PATH)) {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(DEFAULT_CONFIG, null, 2));
    console.log(`Utworzono domyślny plik konfiguracyjny: ${CONFIG_PATH}`);
    return DEFAULT_CONFIG;
  }

  const config = {
    ...DEFAULT_CONFIG,
    ...JSON.parse(fs.readFileSync(CONFIG_PATH, "utf-8")),
  };

  if (!fs.existsSync(config.downloads_path)) {
    fs.mkdirSync(config.downloads_path, { recursive: true });
  }

  if (
    !Number.isInteger(config.concurrent_downloads) ||
    config.concurrent_downloads < 1
  ) {
    config.concurrent_downloads = DEFAULT_CONFIG.concurrent_downloads;
  }

  if (!Number.isInteger(config.retry_attempts) || config.retry_attempts < 0) {
    config.retry_attempts = DEFAULT_CONFIG.retry_attempts;
  }

  if (typeof config.prefer_highest_quality_per_episode !== "boolean") {
    config.prefer_highest_quality_per_episode =
      DEFAULT_CONFIG.prefer_highest_quality_per_episode;
  }

  if (!Number.isInteger(config.fetch_stagger_ms) || config.fetch_stagger_ms < 0) {
    config.fetch_stagger_ms = DEFAULT_CONFIG.fetch_stagger_ms;
  }

  if (!["bar", "json", "off"].includes(config.progress_output_mode)) {
    config.progress_output_mode = DEFAULT_CONFIG.progress_output_mode;
  }

  if (config.downloader !== null && typeof config.downloader !== "string") {
    config.downloader = DEFAULT_CONFIG.downloader;
  }
  if (typeof config.downloader_args !== "string") {
    config.downloader_args = DEFAULT_CONFIG.downloader_args;
  }

  return config;
};

const splitSetCookieHeader = (setCookieHeader) => {
  if (!setCookieHeader) return [];
  return setCookieHeader.split(/,(?=\s*[^;,\s]+=)/g);
};

const extractCookieByName = (cookieHeaderEntries, cookieName) => {
  for (const cookieEntry of cookieHeaderEntries) {
    const cookie = cookieEntry.split(";")[0].trim();
    if (cookie.startsWith(`${cookieName}=`)) {
      return cookie;
    }
  }
  return null;
};

const ensureHttpsUrl = (videoUrl) => {
  let parsed;
  try {
    parsed = new URL(videoUrl);
  } catch {
    throw new Error(`Nieprawidłowy URL materiału wideo: ${videoUrl}`);
  }

  if (parsed.protocol !== "https:") {
    throw new Error("Odrzucono URL bez HTTPS.");
  }
};

const sanitizePathSegment = (value) => {
  return String(value).replace(/[<>:"/\\|?*\x00-\x1F]/g, "_").trim();
};

const runWithConcurrency = async (items, limit, worker) => {
  const queue = [...items];
  const workers = Array.from(
    { length: Math.min(limit, queue.length) },
    async () => {
      while (queue.length > 0) {
        const next = queue.shift();
        await worker(next);
      }
    },
  );
  await Promise.all(workers);
};

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const retryAsync = async (operation, attempts, onRetry) => {
  let lastError;
  for (let attempt = 1; attempt <= attempts + 1; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt <= attempts && onRetry) {
        onRetry(error, attempt);
      }
    }
  }
  throw lastError;
};

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

const parseYtDlpProgress = (line) => {
  const percentMatch = line.match(/(\d+(?:\.\d+)?)%/);
  const etaMatch = line.match(/ETA\s+(\S+)/i);
  const speedMatch = line.match(/at\s+(\S+\/s)/i);
  const totalMatch = line.match(/of\s+(.+?)\s+at\s+/i);

  if (!percentMatch) {
    return null;
  }

  return {
    percent: clamp(Number(percentMatch[1]), 0, 100),
    eta: etaMatch ? etaMatch[1] : null,
    speed: speedMatch ? speedMatch[1] : null,
    total: totalMatch ? totalMatch[1] : null,
  };
};

const formatProgressBar = (percent) => {
  const width = 10;
  const filled = Math.round((percent / 100) * width);
  return `${"█".repeat(filled)}${"░".repeat(width - filled)}`;
};

class ProgressManager {
  constructor() {
    this.slots = {};
    this.nextId = 0;
    this.renderedLineCount = 0;
  }

  allocate(label) {
    const id = this.nextId++;
    this.slots[id] = { label, text: "", finished: false };
    this.render();
    return id;
  }

  update(id, text) {
    if (!this.slots[id]) return;
    this.slots[id].text = text;
    this.render();
  }

  finish(id, text) {
    if (!this.slots[id]) return;
    this.slots[id].text = text || this.slots[id].text;
    this.slots[id].finished = true;
    this.render();
    setTimeout(() => this.release(id), 2000);
  }

  release(id) {
    if (this.slots[id]) {
      delete this.slots[id];
      this.render();
    }
  }

  render() {
    if (!process.stdout.isTTY) return;
    const entries = Object.keys(this.slots)
      .map((k) => this.slots[k])
      .sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }))
      .map((s) => s.text || "");
    try {
      if (this.renderedLineCount > 0) {
        readline.moveCursor(process.stdout, 0, -this.renderedLineCount);
      }
      readline.cursorTo(process.stdout, 0);
      readline.clearScreenDown(process.stdout);
      for (const line of entries) {
        process.stdout.write(line + "\n");
      }
      this.renderedLineCount = entries.length;
    } catch (e) {
      // fallback
    }
  }
}

const progressManager = new ProgressManager();

const createProgressRenderer = (label, mode = "bar") => {
  if (mode === "off") {
    return { draw: () => {}, finish: () => {} };
  }

  if (mode === "json") {
    return {
      draw: (progress, fallbackText) => {
        console.log(
          JSON.stringify({ type: "progress", label, progress: progress || null, text: fallbackText || null }),
        );
      },
      finish: (text) => console.log(JSON.stringify({ type: "done", label, text })),
    };
  }

  if (!process.stdout.isTTY) {
    return {
      draw: (progress, fallbackText) => {
        const percent = progress ? progress.percent : null;
        const bar = percent === null ? "" : formatProgressBar(percent);
        const pieces = [label];
        if (percent !== null) {
          pieces.push(bar, `${Math.round(percent)}%`);
        }
        if (progress?.eta) pieces.push(progress.eta);
        if (progress?.speed) pieces.push(progress.speed);
        if (!progress && fallbackText) pieces.push(fallbackText);
        console.log(pieces.join(" ").trim());
      },
      finish: (text) => console.log(`${label} ${text}`),
    };
  }

  const slotId = progressManager.allocate(label);
  let lastSignature = "";
  return {
    draw: (progress, fallbackText) => {
      const percent = progress ? progress.percent : null;
      const bar = percent === null ? "" : formatProgressBar(percent);
      const pieces = [label];
      if (percent !== null) {
        pieces.push(bar, `${Math.round(percent)}%`);
      }
      if (progress?.eta) pieces.push(progress.eta);
      if (progress?.speed) pieces.push(progress.speed);
      if (!progress && fallbackText) pieces.push(fallbackText);
      const line = pieces.join(" ").trim();
      if (line === lastSignature) return;
      lastSignature = line;
      progressManager.update(slotId, line);
    },
    finish: (text) => {
      progressManager.finish(slotId, `${label} ${text}`);
    },
  };
};

const streamProcessOutput = (stream, progress) => {
  let buffer = "";
  stream.on("data", (chunk) => {
    buffer += chunk.toString();
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parsed = parseYtDlpProgress(trimmed);
      if (parsed) {
        progress.draw(parsed, trimmed);
        continue;
      }
      if (trimmed.toLowerCase().includes("error")) {
        progress.draw(null, trimmed);
      }
    }
  });
};

const checkBinary = (binaryName) => {
  return new Promise((resolve, reject) => {
    const child = spawn("which", [binaryName]);
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`Brak wymaganej komendy: ${binaryName}`));
      }
    });
    child.on("error", (err) => {
      reject(new Error(`Błąd sprawdzania komendy ${binaryName}: ${err.message}`));
    });
  });
};

const ensureRuntimeDependencies = async () => {
  await checkBinary("yt-dlp");
};

const apiRequest = async ({
  path,
  method = "GET",
  cookies = "",
  postData = null,
  port = 443,
  refererPath = "/",
}) => {
  const url = `https://${BASE_HOSTNAME}:${port}${path}`;
  const options = {
    method,
    headers: {
      "User-Agent": USER_AGENT,
      "X-Requested-With": "XMLHttpRequest",
      Origin: `https://${BASE_HOSTNAME}`,
      Referer: `https://${BASE_HOSTNAME}${refererPath}`,
      Cookie: cookies,
    },
  };

  if (postData) {
    options.body = new URLSearchParams(postData);
    options.headers["Content-Type"] =
      "application/x-www-form-urlencoded; charset=UTF-8";
  }

  options.signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);

  const response = await fetch(url, options);

  if (!response.ok) {
    throw new Error(`Błąd sieciowy: Otrzymano status ${response.status}`);
  }

  return response;
};

const performLogin = async (login, password) => {
  const initialResponse = await fetch(`https://${BASE_HOSTNAME}/`, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!initialResponse.ok) {
    throw new Error(
      "Nie udało się nawiązać połączenia w celu uzyskania sesji.",
    );
  }

  const initialSetCookies = initialResponse.headers.getSetCookie
    ? initialResponse.headers.getSetCookie()
    : splitSetCookieHeader(initialResponse.headers.get("set-cookie"));
  const phpSessId = extractCookieByName(initialSetCookies, "PHPSESSID");

  if (!phpSessId) {
    throw new Error("Nie udało się uzyskać PHPSESSID.");
  }

  const loginResponse = await apiRequest({
    path: "/manager.php?action=login",
    method: "POST",
    cookies: phpSessId,
    postData: { login, pass: password },
    refererPath: "/",
  });

  const loginData = await loginResponse.json();
  if (loginData.data !== "OK") {
    throw new Error("Nie udało się zalogować. Sprawdź login i hasło.");
  }

  const loginSetCookies = loginResponse.headers.getSetCookie
    ? loginResponse.headers.getSetCookie()
    : splitSetCookieHeader(loginResponse.headers.get("set-cookie"));

  if (!loginSetCookies || loginSetCookies.length === 0) {
    throw new Error("Nie udało się uzyskać ciasteczek autoryzacyjnych.");
  }

  const userId = extractCookieByName(loginSetCookies, "user_id");
  const userKey = extractCookieByName(loginSetCookies, "user_key");

  if (!userId || !userKey) {
    throw new Error("Nie udało się uzyskać ciasteczek autoryzacyjnych.");
  }

  const finalCookies = [phpSessId, userId, userKey].join("; ");
  return finalCookies;
};

const getAnimeNameSuggestions = async (cookies) => {
  try {
    const response = await apiRequest({
      path: "/manager.php?action=get_anime_names",
      cookies,
    });
    const data = await response.json();
    if (Array.isArray(data.json)) {
      return data.json;
    }
    throw new Error("Serwer zwrócił niepoprawny format nazw anime.");
  } catch (error) {
    console.warn(`[error]: ${error.message}`);
    return [];
  }
};

const searchAnime = async (cookies, query) => {
  const postData = { page: 1, search_type: "name", search: query };
  const response = await apiRequest({
    path: "/manager.php?action=get_search",
    method: "POST",
    cookies,
    postData,
  });
  const data = await response.json();
  const htmlContent = data.data;
  const matches = [...htmlContent.matchAll(/\/anime\/([a-zA-Z0-9_-]+)/g)];
  return [...new Set(matches.map((m) => m[1]))];
};

const getEpisodes = async (cookies, animeSlug) => {
  const response = await apiRequest({ path: `/anime/${animeSlug}`, cookies });
  const html = await response.text();
  const regex =
    /<li.*?class="[^"]*list-group-item[^"]*".*?title="(.*?)".*?ep_id="(\d+)".*?>/gs;
  const matches = [...html.matchAll(regex)];
  let episodeCounter = 0;
  let trailerCounter = 0;
  return matches.map((m) => {
    const title = m[1];
    const isTrailer = /zwiastun|trailer|teaser|zapowiedź/i.test(title);
    if (isTrailer) {
      trailerCounter++;
      return { title, ep_id: m[2], number: trailerCounter, type: "trailer" };
    } else {
      episodeCounter++;
      return { title, ep_id: m[2], number: episodeCounter, type: "episode" };
    }
  });
};

const fetchEpisodeLinks = async (cookies, episodeId, animeSlug) => {
  const staggerMs = 2500; 
  let now = Date.now();
  let myWaitTime = 0;

  if (global.nextAllowedFetchTime > now) {
    myWaitTime = global.nextAllowedFetchTime - now;
    global.nextAllowedFetchTime += staggerMs;
  } else {
    global.nextAllowedFetchTime = now + staggerMs;
  }

  if (myWaitTime > 0) {
    console.log(`[Anty-Ban API] Blokada kolejki. Czekam ${myWaitTime} ms...`);
    await delay(myWaitTime);
  }

  const response = await apiRequest({
    path: `/Player/${episodeId}`,
    port: 8443,
    cookies,
    refererPath: `/anime/${animeSlug}`,
  });
  const data = await response.json();
  if (!Array.isArray(data))
    throw new Error("Serwer zwrócił niepoprawny format linków odcinka.");
  return data.map((item) => ({ ...item, res: Number(item.res) || 0 }));
};

const findFirstValidEpisodeLinks = async (cookies, episodes, animeSlug) => {
  console.log("\nSprawdzanie dostępnych jakości...");
  for (const episode of episodes.filter((ep) => ep.type === "episode")) {
    try {
      const links = await fetchEpisodeLinks(cookies, episode.ep_id, animeSlug);
      console.log(
        `Jakości zweryfikowane na podstawie odcinka: "${episode.title}"`,
      );
      return links;
    } catch (error) {
      console.warn(
        `Nie udało się pobrać linków dla "${episode.title}". Próbuję następny...`,
      );
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  return null;
};

const downloadVideo = (videoUrl, destinationPath, options = {}) => {
  const {
    logPrefix = "[yt-dlp]",
    socketTimeoutSec = 20,
    progressOutputMode = "bar",
    downloader = null,
    downloaderArgs = "",
  } = options;

  return new Promise((resolve, reject) => {
    ensureHttpsUrl(videoUrl);

    const progress = createProgressRenderer(
      `${logPrefix} ${path.basename(destinationPath)}`,
      progressOutputMode,
    );
    progress.draw(null, "start");

    const ytArgs = [];
    if (downloader) {
      ytArgs.push("--downloader", String(downloader));
      if (downloaderArgs && String(downloaderArgs).trim()) {
        ytArgs.push("--downloader-args", String(downloaderArgs));
      }
    }
    ytArgs.push(
      "--no-part",
      "--newline",
      "--socket-timeout",
      String(socketTimeoutSec),
      "-R",
      "3",
      "--fragment-retries",
      "3",
      "--retry-sleep",
      "1",
      "-o",
      destinationPath,
      videoUrl,
    );

    const ytDlp = spawn("yt-dlp", ytArgs);

    if (progressOutputMode !== "off") {
      streamProcessOutput(ytDlp.stdout, progress);
      streamProcessOutput(ytDlp.stderr, progress);
    }

    ytDlp.on("close", (code) => {
      if (code === 0) {
        progress.finish("100% gotowe");
        resolve();
      } else {
        progress.finish(`błąd (kod ${code})`);
        reject(new Error(`yt-dlp zakończył działanie z kodem błędu ${code}.`));
      }
    });
    ytDlp.on("error", (err) =>
      reject(new Error(`Błąd yt-dlp: ${err.message}`)),
    );
  });
};

const selectEpisodesForDownload = async (episodes, onCancel) => {
  const { selectionMode } = await prompts(
    {
      type: "select",
      name: "selectionMode",
      message: "Tryb wyboru odcinków",
      choices: [
        { title: "Wszystkie odcinki", value: "all" },
        { title: "Zakres odcinków", value: "range" },
        { title: "Wybór ręczny", value: "manual" },
      ],
    },
    { onCancel },
  );

  if (!selectionMode) return [];

  if (selectionMode === "all") {
    return episodes;
  }

  if (selectionMode === "range") {
    const episodeNumbers = episodes.map((episode) => episode.number);
    const minEpisode = Math.min(...episodeNumbers);
    const maxEpisode = Math.max(...episodeNumbers);

    const { startEpisode, endEpisode } = await prompts(
      [
        {
          type: "number",
          name: "startEpisode",
          message: `Od którego odcinka? (${minEpisode}-${maxEpisode})`,
          initial: minEpisode,
          min: minEpisode,
          max: maxEpisode,
        },
        {
          type: "number",
          name: "endEpisode",
          message: `Do którego odcinka? (${minEpisode}-${maxEpisode})`,
          initial: maxEpisode,
          min: minEpisode,
          max: maxEpisode,
        },
      ],
      { onCancel },
    );

    if (
      startEpisode === undefined ||
      endEpisode === undefined ||
      startEpisode > endEpisode
    ) {
      console.log("Niepoprawny zakres odcinków.");
      return [];
    }

    return episodes.filter(
      (episode) =>
        episode.number >= startEpisode && episode.number <= endEpisode,
    );
  }

  const { episodesToDownload } = await prompts(
    {
      type: "multiselect",
      name: "episodesToDownload",
      message: "Zaznacz odcinki do pobrania",
      choices: episodes.map((ep) => ({ title: ep.title, value: ep })),
      hint: "Spacja zaznacza, Enter zatwierdza",
    },
    { onCancel },
  );

  return episodesToDownload || [];
};

const handleDownloading = async (
  config,
  cookies,
  episodes,
  animeSlug,
  onCancel,
  presetQuality = null,
  presetEpisodes = null,
  presetPreferHighest = null,
) => {

  let lastFetchPromise = Promise.resolve();

  const linksData = await findFirstValidEpisodeLinks(
    cookies,
    episodes,
    animeSlug,
  );
  if (!linksData) {
    console.error("\n[error]: Nie można określić dostępnych jakości.");
    return;
  }
  linksData.sort((a, b) => (b.res || 0) - (a.res || 0));

  let preferHighest = presetPreferHighest;
  if (preferHighest === null) {
    const modeAnswer = await prompts(
      {
        type: "select",
        name: "qualityMode",
        message: "Tryb jakości",
        choices: [
          {
            title: "Stała jakość dla wszystkich odcinków",
            value: "fixed",
          },
          {
            title: "Preferuj najwyższą jakość dla każdego odcinka",
            value: "highest",
          },
        ],
        initial: config.prefer_highest_quality_per_episode ? 1 : 0,
      },
      { onCancel },
    );
    preferHighest = modeAnswer.qualityMode === "highest";
  }

  let selectedQuality = presetQuality;
  if (!preferHighest && selectedQuality === null) {
    const answer = await prompts(
      {
        type: "select",
        name: "selectedQuality",
        message: "Jaką jakość pobieramy?",
        choices: linksData.map((link) => ({
          title: link.label,
          value: link.res,
        })),
      },
      { onCancel },
    );
    selectedQuality = answer.selectedQuality;
  }
  if (!preferHighest && selectedQuality === undefined) return;

  const episodesToDownload =
    presetEpisodes || (await selectEpisodesForDownload(episodes, onCancel));
  if (!episodesToDownload || episodesToDownload.length === 0) {
    console.log("Nie wybrano żadnych odcinków.");
    return;
  }

  const animeDownloadPath = path.join(config.downloads_path, animeSlug);
  fs.mkdirSync(animeDownloadPath, { recursive: true });

  const tasks = episodesToDownload.map((episode) => {
    const safeSlug = sanitizePathSegment(animeSlug);
    const fileName =
      episode.type === "trailer"
        ? `Trailer ${episode.number}.mp4`
        : `Episode ${episode.number}.mp4`;
    const safeFileName = sanitizePathSegment(fileName);
    return {
      episode,
      fullPath: path.join(config.downloads_path, safeSlug, safeFileName),
    };
  });

  const existingFiles = tasks.filter((task) => fs.existsSync(task.fullPath));
  if (existingFiles.length > 0) {
    console.log(
      `\nPomijam ${existingFiles.length} plików, bo już istnieją na dysku.`,
    );
  }

  const pendingTasks = tasks.filter((task) => !fs.existsSync(task.fullPath));
  if (pendingTasks.length === 0) {
    console.log("Wszystkie wybrane odcinki są już pobrane.");
    return;
  }

  let effectiveConcurrency = config.concurrent_downloads;
  try {
    const { concurrency } = await prompts(
      {
        type: "number",
        name: "concurrency",
        message: `Ile równoległych pobrań? (1-${Math.max(1, config.concurrent_downloads * 8)})`,
        initial: config.concurrent_downloads,
        min: 1,
      },
      { onCancel },
    );
    if (Number.isInteger(concurrency) && concurrency >= 1) {
      effectiveConcurrency = concurrency;
    }
  } catch (e) {
    effectiveConcurrency = config.concurrent_downloads;
  }

  console.log(
    `\nRozpoczynanie pobierania ${pendingTasks.length} odcinków (równolegle: ${effectiveConcurrency})...`,
  );

  let processed = 0;

  if (typeof global.nextAllowedFetchTime !== "number") {
    global.nextAllowedFetchTime = Date.now();
  }

  await runWithConcurrency(
    pendingTasks,
    effectiveConcurrency,
    async ({ episode, fullPath }) => {
      processed += 1;
      const prefix = `[${processed}/${pendingTasks.length}]`;

      try {
        const staggerMs = config.fetch_stagger_ms || 2500; 
        let now = Date.now();
        let myWaitTime = 0;

        if (global.nextAllowedFetchTime > now) {
          myWaitTime = global.nextAllowedFetchTime - now;
          global.nextAllowedFetchTime += staggerMs;
        } else {
          global.nextAllowedFetchTime = now + staggerMs;
        }

        if (myWaitTime > 0) {
          console.log(`\n${prefix} [Anty-Ban] Blokada kolejki. Czekam ${myWaitTime} ms przed pobraniem linków...`);
          await delay(myWaitTime);
        }

        console.log(`\n${prefix} Pobieram linki dla: ${episode.title}`);
        const episodeLinks = await fetchEpisodeLinks(cookies, episode.ep_id, animeSlug);

        const fixedQualityLink = episodeLinks.find(
          (link) => link.res === selectedQuality,
        );

        let finalTargetLink = fixedQualityLink;
        if (preferHighest) {
          const sortedByQuality = episodeLinks
            .filter((link) => link.src)
            .sort((a, b) => (b.res || 0) - (a.res || 0));
          finalTargetLink = sortedByQuality[0] || null;
        }

        if (!finalTargetLink) {
          console.log(
            preferHighest
              ? `${prefix} Brak dostępnych jakości dla tego odcinka, pomijam.`
              : `${prefix} Jakość ${selectedQuality}p dla tego odcinka nie istnieje, pomijam.`,
          );
          return;
        }

        await retryAsync(
          () =>
            downloadVideo(finalTargetLink.src, fullPath, {
              logPrefix: prefix,
              socketTimeoutSec: config.yt_dlp_socket_timeout_sec,
              progressOutputMode: config.progress_output_mode,
              downloader: config.downloader,
              downloaderArgs: config.downloader_args,
            }),
          config.retry_attempts,
          (error, attempt) => {
            console.log(
              `${prefix} Błąd pobierania (próba ${attempt}/${config.retry_attempts}): ${error.message}`,
            );
          },
        );
      } catch (e) {
        console.error(`${prefix} [error] ${episode.number}: ${e.message}`);
      }
    },
  );

  console.log("\nPobieranie zakończone.");
};

const chooseEpisodes = (allEpisodes, includeTrailers) => {
  if (includeTrailers) {
    return allEpisodes;
  }
  return allEpisodes.filter((episode) => episode.type === "episode");
};

const parseEpisodeList = (value) => {
  const tokens = String(value)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const selected = new Set();

  for (const token of tokens) {
    const rangeMatch = token.match(/^(\d+)\s*[-:]\s*(\d+)$/);
    if (rangeMatch) {
      const start = Number(rangeMatch[1]);
      const end = Number(rangeMatch[2]);
      if (start > end) {
        throw new Error(`Niepoprawny zakres w --episodes: ${token}`);
      }
      for (let n = start; n <= end; n += 1) {
        selected.add(n);
      }
      continue;
    }

    const single = Number(token);
    if (!Number.isInteger(single) || single < 1) {
      throw new Error(`Niepoprawny numer odcinka w --episodes: ${token}`);
    }
    selected.add(single);
  }

  return selected;
};

const selectEpisodesFromCli = (episodes, cliArgs) => {
  if (cliArgs.all) {
    return episodes;
  }

  if (cliArgs.range) {
    const match = String(cliArgs.range).match(/^(\d+)\s*[-:]\s*(\d+)$/);
    if (!match) {
      throw new Error("Niepoprawna wartość --range. Użyj np. 1-80");
    }
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (start > end) {
      throw new Error("W --range początek nie może być większy niż koniec.");
    }
    return episodes.filter((episode) => episode.number >= start && episode.number <= end);
  }

  if (cliArgs.episodes) {
    const selectedNumbers = parseEpisodeList(cliArgs.episodes);
    return episodes.filter((episode) => selectedNumbers.has(episode.number));
  }

  return episodes;
};

const resolveAnimeSlugFromInput = async (cookies, animeInput) => {
  const searchResults = await searchAnime(cookies, animeInput);
  if (searchResults.length === 0) {
    throw new Error(`Nie znaleziono anime dla: ${animeInput}`);
  }

  const normalizedInput = String(animeInput).toLowerCase();
  const exact = searchResults.find((slug) => slug.toLowerCase() === normalizedInput);
  return exact || searchResults[0];
};

const runNonInteractiveDownload = async (config, cliArgs) => {
  const login = cliArgs.login || process.env.OGLADAJANIME_LOGIN;
  const pass = cliArgs.pass || process.env.OGLADAJANIME_PASS;
  const animeInput = cliArgs.anime;

  if (!login || !pass) {
    throw new Error("Tryb non-interactive wymaga --login/--pass lub OGLADAJANIME_LOGIN/OGLADAJANIME_PASS.");
  }
  if (!animeInput) {
    throw new Error("Tryb non-interactive wymaga --anime.");
  }

  const effectiveConfig = { ...config };
  if (cliArgs.concurrency !== undefined) {
    const parsedConcurrency = Number(cliArgs.concurrency);
    if (!Number.isInteger(parsedConcurrency) || parsedConcurrency < 1) {
      throw new Error("--concurrency musi być liczbą całkowitą >= 1");
    }
    effectiveConfig.concurrent_downloads = parsedConcurrency;
  }

  if (cliArgs["progress-output"] !== undefined) {
    const mode = String(cliArgs["progress-output"]);
    if (!["bar", "json", "off"].includes(mode)) {
      throw new Error("--progress-output musi mieć wartość bar, json albo off");
    }
    effectiveConfig.progress_output_mode = mode;
  }

  if (cliArgs.downloader !== undefined) {
    effectiveConfig.downloader = String(cliArgs.downloader) || null;
  }
  if (cliArgs["downloader-args"] !== undefined) {
    effectiveConfig.downloader_args = String(cliArgs["downloader-args"]) || "";
  }

  if (effectiveConfig.downloader === "aria2c") {
    try {
      await checkBinary("aria2c");
    } catch (err) {
      throw new Error("Wybrano downloader aria2c, lecz nie znaleziono komendy 'aria2c' w PATH.");
    }
  }

  const includeTrailers =
    cliArgs["include-trailers"] !== undefined
      ? true
      : effectiveConfig.include_trailers;

  const preferHighest =
    cliArgs["prefer-highest"] !== undefined
      ? true
      : effectiveConfig.prefer_highest_quality_per_episode;

  console.log("\nLogowanie...");
  const cookies = await performLogin(login, pass);
  console.log("Zalogowano pomyślnie.");

  const selectedAnimeSlug = await resolveAnimeSlugFromInput(cookies, animeInput);
  console.log(`Wybrane anime: ${selectedAnimeSlug}`);

  const allEpisodes = await getEpisodes(cookies, selectedAnimeSlug);
  const episodes = chooseEpisodes(allEpisodes, includeTrailers);
  if (episodes.length === 0) {
    throw new Error("Brak odcinków do pobrania.");
  }

  const selectedEpisodes = selectEpisodesFromCli(episodes, cliArgs);
  if (selectedEpisodes.length === 0) {
    throw new Error("Filtr odcinków zwrócił pustą listę.");
  }

  const linksData = await findFirstValidEpisodeLinks(
    cookies,
    selectedEpisodes,
    selectedAnimeSlug,
  );
  if (!linksData) {
    throw new Error("Nie można określić dostępnych jakości.");
  }
  linksData.sort((a, b) => (b.res || 0) - (a.res || 0));

  let selectedQuality = null;
  if (!preferHighest) {
    selectedQuality =
      cliArgs.quality !== undefined ? Number(cliArgs.quality) : linksData[0].res;

    if (!Number.isInteger(selectedQuality) || selectedQuality < 1) {
      throw new Error("--quality musi być dodatnią liczbą całkowitą (np. 720)");
    }
  }

  console.log(
    preferHighest
      ? `Wybrano ${selectedEpisodes.length} odcinków, tryb jakości: preferuj najwyższą per odcinek, równoległość ${effectiveConfig.concurrent_downloads}.`
      : `Wybrano ${selectedEpisodes.length} odcinków, jakość ${selectedQuality}p, równoległość ${effectiveConfig.concurrent_downloads}.`,
  );
  await handleDownloading(
    effectiveConfig,
    cookies,
    selectedEpisodes,
    selectedAnimeSlug,
    () => {},
    selectedQuality,
    selectedEpisodes,
    preferHighest,
  );
};

async function main() {
  const config = loadConfig();
  const cliArgs = parseCliArgs(process.argv.slice(2));

  const onCancel = () => {
    throw new UserCancelledError();
  };

  try {
    await ensureRuntimeDependencies();

    if (cliArgs.help) {
      printCliHelp();
      return;
    }

    const useNonInteractive = Boolean(
      cliArgs["non-interactive"] ||
        cliArgs.anime ||
        cliArgs.range ||
        cliArgs.episodes ||
        cliArgs.all,
    );

    if (useNonInteractive) {
      console.log("Tryb non-interactive włączony.");
      await runNonInteractiveDownload(config, cliArgs);
      return;
    }

    console.clear();
    console.log(
      figlet.textSync("OgladajAnime", { font: "4Max" }),
      "bulkscrapper by rafxi, base from k0aziu (v1.0)",
    );
    console.log("");
    console.log(
      'Tryb: pobieranie odcinków (bulk). Katalog docelowy ustawisz w pliku config.json przez pole "downloads_path".',
    );
    console.log("");
    console.log("Zaloguj się do ogladajanime.pl:");
    console.log("");

    const credentials = await prompts(
      [
        { type: "text", name: "login", message: "Podaj login" },
        { type: "password", name: "pass", message: "Podaj hasło" },
      ],
      { onCancel },
    );
    if (!credentials.login || !credentials.pass) return;

    console.log("\nLogowanie...");
    const cookies = await performLogin(credentials.login, credentials.pass);
    console.log("Zalogowano pomyślnie.");

    const animeNameSuggestions = await getAnimeNameSuggestions(cookies);
    const animeChoices = animeNameSuggestions.map((title) => ({
      title,
      value: title,
    }));

    while (true) {
      try {
        const { searchQuery } = await prompts(
          {
            type: "autocomplete",
            name: "searchQuery",
            message: "\nWpisz nazwę anime",
            choices: animeChoices,
            suggest: (input, choices) => {
              if (!input) return choices;
              const lowercasedInput = input.toLowerCase();
              return choices.filter((choice) =>
                choice.title.toLowerCase().includes(lowercasedInput),
              );
            },
          },
          { onCancel },
        );
        if (!searchQuery) break;

        const searchResults = await searchAnime(cookies, searchQuery);
        if (searchResults.length === 0) {
          console.log("Nie znaleziono anime dla podanej nazwy.");
          continue;
        }

        const { selectedAnimeSlug } = await prompts(
          {
            type: "select",
            name: "selectedAnimeSlug",
            message: "Wybierz anime z listy",
            choices: searchResults.map((slug) => ({
              title: slug.replace(/-/g, " "),
              value: slug,
            })),
          },
          { onCancel },
        );
        if (!selectedAnimeSlug) continue;

        const allEpisodes = await getEpisodes(cookies, selectedAnimeSlug);
        const episodes = chooseEpisodes(allEpisodes, config.include_trailers);

        if (episodes.length === 0) {
          console.log("Brak odcinków do pobrania.");
          continue;
        }

        await handleDownloading(config, cookies, episodes, selectedAnimeSlug, onCancel);

        const { searchAgain } = await prompts(
          {
            type: "confirm",
            name: "searchAgain",
            message: "Chcesz pobrać kolejne anime?",
            initial: true,
          },
          { onCancel },
        );
        if (!searchAgain) break;
      } catch (error) {
        if (error instanceof UserCancelledError) {
          console.log("\nAnulowano. Powrót do wyszukiwania anime...\n");
          continue;
        }
        throw error;
      }
    }
  } catch (error) {
    if (!(error instanceof UserCancelledError)) {
      console.error(`\n[error] ${error.message}`);
    }
  } finally {
    console.log("\nKoniec działania.");
    exit();
  }
}

main();
