import { handleChatRequest } from "../../../host/proxyCore.js";

export const maxDuration = 60;

export async function POST(request: Request) {
  return handleChatRequest(request);
}
