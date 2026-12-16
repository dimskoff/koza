// SPDX-License-Identifier: MPL-2.0
import type { SiteConfig } from "@/lib/site";
import type { RtcRoute } from "./transport-policy";

type IceSite = Pick<SiteConfig, "localIceOnly" | "stunUrls">;
type TurnResult = { server?: RTCIceServer; expiresAt: number; failed?: boolean };

const CONFIG_TIMEOUT_MS = 2_500;
const NEGATIVE_TTL_MS = 15_000;

/** One in-flight request per tab, including a short-lived negative cache.
 * Never preload relay credentials before the room policy is known. */
export class IceDirectory {
  private cached?: TurnResult;
  private pending?: Promise<TurnResult>;

  constructor(
    private readonly request: (url: string, init: RequestInit) => Promise<Response>
      = (url, init) => fetch(url, init),
    private readonly now: () => number = () => Date.now(),
    private readonly timeoutMs: number = CONFIG_TIMEOUT_MS,
  ) {}

  async servers(site: IceSite, directOnly: boolean, onFailure: () => void): Promise<RTCIceServer[]> {
    if (site.localIceOnly) return [];
    const stun = site.stunUrls.filter((url) => /^stuns?:/i.test(url));
    const servers: RTCIceServer[] = stun.length ? [{ urls: stun }] : [];
    if (directOnly) return servers;

    if (!this.cached || this.cached.expiresAt <= this.now()) {
      this.pending ??= this.lookup().finally(() => { this.pending = undefined; });
      this.cached = await this.pending;
    }
    const result = this.cached;
    if (result.failed) onFailure();
    if (result.server && result.expiresAt > this.now()) servers.push(result.server);
    return servers;
  }

  private async lookup(): Promise<TurnResult> {
    const started = this.now();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.request("/api/v1/turn", { cache: "no-store", signal: controller.signal });
      if (!response.ok) throw new Error("ICE configuration unavailable");
      const { turn } = await response.json();
      if (!turn) return { expiresAt: this.now() + NEGATIVE_TTL_MS };
      const urls = (Array.isArray(turn.urls) ? turn.urls : [turn.urls])
        .filter((url: unknown): url is string => typeof url === "string" && /^turns?:/i.test(url));
      const ttl = Number(turn.ttl) * 1_000;
      if (!urls.length || typeof turn.username !== "string" || !turn.username ||
          typeof turn.credential !== "string" || !turn.credential || !Number.isFinite(ttl) || ttl <= 0) {
        throw new Error("Invalid ICE configuration");
      }
      const margin = Math.min(60_000, Math.max(1_000, ttl / 10));
      return {
        server: { urls, username: turn.username, credential: turn.credential },
        expiresAt: started + ttl - margin,
      };
    } catch {
      return { expiresAt: this.now() + NEGATIVE_TTL_MS, failed: true };
    } finally {
      clearTimeout(timeout);
    }
  }
}

export const iceDirectory = new IceDirectory();

type Candidate = { candidateType?: string; type?: string | null; protocol?: string | null };
export function classifyPair(local?: Candidate, remote?: Candidate): RtcRoute {
  const localType = local?.candidateType ?? local?.type;
  const remoteType = remote?.candidateType ?? remote?.type;
  if (localType === "relay" || remoteType === "relay") return "turn";
  const direct = (type?: string | null) => type === "host" || type === "srflx" || type === "prflx";
  if (direct(localType) && direct(remoteType) &&
      local?.protocol?.toLowerCase() === "udp" && remote?.protocol?.toLowerCase() === "udp") {
    return "direct";
  }
  return "unknown";
}

/** Never infer UDP from missing evidence or a merely nominated pair. */
export async function inspectRoute(pc: RTCPeerConnection): Promise<RtcRoute> {
  const pair = pc.sctp?.transport?.iceTransport?.getSelectedCandidatePair?.();
  if (pair) {
    const route = classifyPair(pair.local, pair.remote);
    if (route !== "unknown") return route;
  }
  const stats = await pc.getStats();
  let selectedId: string | undefined;
  let explicitId: string | undefined;
  stats.forEach((s, id) => {
    if (s.type === "transport" && s.selectedCandidatePairId) selectedId = s.selectedCandidatePairId;
    if (s.type === "candidate-pair" && s.selected && s.state === "succeeded") explicitId = id;
  });
  const selected = stats.get(selectedId ?? explicitId ?? "");
  if (!selected || (selected.state && selected.state !== "succeeded")) return "unknown";
  return classifyPair(stats.get(selected.localCandidateId), stats.get(selected.remoteCandidateId));
}
