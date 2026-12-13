/**
 * The app's API client. Until apps/server is deployed alongside, the client is the in-memory mock
 * and every screen that uses it says so ("Local"). Set VITE_BP_API=/api to talk to a real server.
 */
import { type ApiClient, HttpApiClient, MockApiClient } from "./api";

const base = (import.meta.env.VITE_BP_API as string | undefined) ?? "";
export const api: ApiClient = base ? new HttpApiClient(base) : new MockApiClient();
export const apiIsLocal = api.kind === "mock";
