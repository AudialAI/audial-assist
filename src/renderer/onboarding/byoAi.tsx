// "You bring the AI": the app includes no AI model. The user's own AI app runs it, signed in to their own account,
// and its provider bills what they use, never Audial. Said on the first run where the AI is chosen, and in Help.
import { APP_NAME } from "../../shared/brand";
import { AGENT_NAMES, type AgentId } from "../../shared/types";

export const BYO_LEAD = `${APP_NAME} includes no AI model. The AI is your own: you sign in with your own account, and its provider bills you for what you use, not Audial.`;
export const AUDIAL_PLAN_LINE = "Audial's own tools (stems, synth presets, transcription and more) are separate: they run on your Audial plan.";

interface Link { label: string; url: string }
/** How each AI is paid for, and its vendor's pages (plans and prices, each with its own sign-up). */
export const BYO_AI: Record<AgentId, { billing: string; links: Link[] }> = {
  claude: { billing: "A Claude subscription or Anthropic API credits", links: [
    { label: "Claude plans", url: "https://claude.com/pricing" },
    { label: "Anthropic API pricing", url: "https://platform.claude.com/docs/en/about-claude/pricing" },
  ] },
  codex: { billing: "A ChatGPT subscription or OpenAI API credits", links: [
    { label: "ChatGPT plans", url: "https://chatgpt.com/pricing" },
    { label: "OpenAI API pricing", url: "https://openai.com/api/pricing/" },
  ] },
  opencode: { billing: "A provider such as OpenRouter, or a free open-source model", links: [
    { label: "OpenRouter pricing", url: "https://openrouter.ai/pricing" },
    { label: "Free and local models", url: "https://opencode.ai/docs/providers/" },
  ] },
};

const AGENTS: AgentId[] = ["claude", "codex", "opencode"];
const lower = (s: string) => s[0].toLowerCase() + s.slice(1);

/** A vendor's pages, opened in the browser. */
export function VendorLinks({ agent }: { agent: AgentId }) {
  return (
    <span className="vendor-links">
      {BYO_AI[agent].links.map((l) => (
        <a key={l.url} href={l.url} onClick={(e) => { e.preventDefault(); void window.audial.openExternal(l.url); }}>{l.label}</a>
      ))}
    </span>
  );
}

/** Help's section: who brings the AI and who bills it, for each of the three. */
export function YouBringTheAi() {
  return (
    <>
      <h4>You bring the AI</h4>
      <p className="small">{BYO_LEAD}</p>
      <ul className="byo-list small">
        {AGENTS.map((a) => (
          <li key={a}>
            <span><b>{AGENT_NAMES[a]}</b>: {lower(BYO_AI[a].billing)}.</span>{" "}
            <VendorLinks agent={a} />
          </li>
        ))}
      </ul>
      <p className="small">{AUDIAL_PLAN_LINE}</p>
    </>
  );
}
