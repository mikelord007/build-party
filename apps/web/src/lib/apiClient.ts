/**
 * The app's API client: always the real server API, same origin (`/api`; the Vite dev server
 * proxies it, production is served by the server itself). `VITE_BP_API` overrides the base path.
 */
import { type ApiClient, HttpApiClient } from "./api";

const base = (import.meta.env.VITE_BP_API as string | undefined) || "/api";
export const api: ApiClient = new HttpApiClient(base);
