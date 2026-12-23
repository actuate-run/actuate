import { spawn } from "node:child_process";
import { hostname } from "node:os";
import { CliError } from "./account.js";
import { ApiError, api } from "./api.js";
import { CLI } from "./invocation.js";

interface LoginStart {
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  /** Seconds. */
  expiresIn: number;
  interval: number;
}

type LoginPoll = { status: "pending" | "denied" | "expired" } | { status: "approved"; token: string };

export interface BrowserLoginOptions {
  out: (line: string) => void;
  /** Open the page (default: openBrowser when there is a person and a screen). */
  open?: (url: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

/** Only ever a web page: the URL comes from the API, and it is handed to the system's opener. */
function isWebUrl(url: string): boolean {
  return URL.canParse(url) && ["https:", "http:"].includes(new URL(url).protocol);
}

/** Whether a browser opened from here would reach the person: not over SSH, in CI or a container without a display. */
export function canOpenBrowser(env: NodeJS.ProcessEnv = process.env, platform = process.platform, tty = Boolean(process.stdout.isTTY)): boolean {
  if (!tty || env.CI || env.SSH_CONNECTION || env.SSH_TTY) return false;
  return platform === "darwin" || platform === "win32" || Boolean(env.DISPLAY || env.WAYLAND_DISPLAY || env.WSL_DISTRO_NAME);
}

/** Best effort: the URL is printed too. The arguments never go through a shell. */
export function openBrowser(url: string): void {
  if (!isWebUrl(url)) return;
  const [command, args] =
    process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]] : ["xdg-open", [url]];
  const child = spawn(command as string, args as string[], { stdio: "ignore", detached: true });
  child.on("error", () => {});
  child.unref();
}

/**
 * Sign in through the dashboard: show a code, wait until the person allows it there, and return the new token.
 * Null when this API has no browser sign-in (an older one), so the caller can ask for a token instead.
 */
export async function browserLogin(apiUrl: string, opts: BrowserLoginOptions): Promise<string | null> {
  const { out } = opts;
  const creds = { apiUrl, token: "" };
  let start: LoginStart;
  try {
    start = await api<LoginStart>(creds, "/cli/login", { method: "POST", body: JSON.stringify({ device: hostname() }) });
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
  if (!isWebUrl(start.verificationUrl)) throw new CliError(`${apiUrl} answered with something that isn't a web page to sign in on.`);
  out(`\n  Your code: ${start.userCode}\n\n  Allow it at ${start.verificationUrl}\n`);
  (opts.open ?? ((url) => canOpenBrowser() && openBrowser(url)))(start.verificationUrl);
  out(`Waiting for you to allow it (up to ${Math.round(start.expiresIn / 60)} minutes; Ctrl+C to stop)…`);

  const sleep = opts.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const seconds = Math.max(1, start.interval);
  for (let waited = 0; waited < start.expiresIn; waited += seconds) {
    await sleep(seconds * 1000);
    let poll: LoginPoll;
    try {
      poll = await api<LoginPoll>(creds, "/cli/login/token", { method: "POST", body: JSON.stringify({ deviceCode: start.deviceCode }) });
    } catch (err) {
      // A dropped connection or a busy server isn't the end of the sign-in; a refusal is.
      if (err instanceof ApiError && err.status !== 429 && err.status < 500) throw err;
      continue;
    }
    if (poll.status === "approved") return poll.token;
    if (poll.status === "denied") throw new CliError("The sign-in was denied in the dashboard.");
    if (poll.status === "expired") break;
  }
  throw new CliError(`The code expired before it was allowed. Run \`${CLI} login\` again.`);
}

/** A token piped in (`echo $TOKEN | actuate login`), or "" when nothing is: an agent's shell often has an open, silent stdin. */
export async function pipedToken(input: NodeJS.ReadStream = process.stdin, waitMs = 500): Promise<string> {
  if (input.isTTY) return "";
  return new Promise((resolve) => {
    let text = "";
    const done = () => {
      clearTimeout(timer);
      input.removeAllListeners("data").removeAllListeners("end").removeAllListeners("error");
      input.pause();
      input.unref?.();
      resolve(text.trim().split(/\s+/)[0] ?? "");
    };
    const timer = setTimeout(done, waitMs);
    input.setEncoding("utf8");
    input.on("data", (chunk) => {
      text += String(chunk);
      if (text.includes("\n")) done();
    });
    input.on("end", done).on("error", done);
  });
}
