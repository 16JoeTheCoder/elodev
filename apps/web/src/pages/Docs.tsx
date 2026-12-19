import { useEffect, type ReactNode } from "react";
import { useLocation } from "react-router";
import {
  API,
  ELO_TITLE_THRESHOLDS,
  PROVISIONAL_BAND_SLACK,
  PROVISIONAL_SOLVES,
  PUBLIC_ORIGIN,
  EASY_BONUS,
  MASTERY_TARGET_MAX,
  SKIP_BONUS,
  TOP_WEIGHTS,
} from "@elodev/contracts";

const CSS = `
.dc { display: grid; grid-template-columns: 180px minmax(0, 1fr); gap: var(--space-6); align-items: start; }
.dc-toc { position: sticky; top: 84px; display: grid; gap: var(--space-1); }
.dc-toc a { color: var(--text-muted); text-decoration: none; padding: 6px 10px; border-radius: var(--radius-sharp); font-size: 13px; border: 1px solid transparent; transition: color var(--dur-fast) var(--ease-out), border-color var(--dur-fast) var(--ease-out), background var(--dur-fast) var(--ease-out); }
.dc-toc a:hover { color: var(--ice); background: var(--elevated); border-color: var(--hairline); }
.dc-body { display: grid; gap: var(--space-4); max-width: 800px; min-width: 0; }
.dc-body h1 { margin: 0; font-size: clamp(30px, 5vw, 44px); letter-spacing: -0.035em; line-height: 1.1; }
.dc-body section { scroll-margin-top: 84px; min-width: 0; }
.dc-body h2 { margin: 0 0 var(--space-3); font-size: 21px; letter-spacing: -0.025em; color: var(--ice); }
.dc-body h3 { margin: var(--space-5) 0 var(--space-2); font-size: 14px; font-family: var(--font-mono); color: var(--cyan); text-transform: uppercase; letter-spacing: 0.05em; }
.dc-body p, .dc-body li { color: var(--text-muted); font-size: 15px; line-height: 1.65; }
.dc-body p { margin: 0 0 var(--space-3); } .dc-body li { margin-bottom: 6px; }
.dc-body ul, .dc-body ol { margin: 0 0 var(--space-3); padding-left: 1.3em; }
.dc-body pre { margin: 0 0 var(--space-3); padding: var(--space-3) var(--space-4); overflow-x: auto; font-size: 13px; background: #060911; border-radius: var(--radius-sharp); }
.dc-body p code, .dc-body li code { color: var(--ice); font-size: 0.9em; overflow-wrap: anywhere; }
.dc-body table { border-collapse: collapse; width: 100%; } .dc-body td, .dc-body th { padding: 8px 0; border-top: 1px solid var(--hairline); text-align: left; }
.dc-body th { color: var(--text-dim); font-weight: 600; font-size: 11px; font-family: var(--font-mono); text-transform: uppercase; letter-spacing: 0.06em; border-top: 0; }
@media (max-width: 860px) { .dc { grid-template-columns: minmax(0, 1fr); } .dc-toc { position: static; display: flex; flex-wrap: wrap; } }
`;

const SECTIONS = [
  ["install", "Install"],
  ["claim", "Claim your rating"],
  ["elo", "How Elo works"],
  ["badges", "GitHub badge"],
  ["mcp", "Admin MCP"],
] as const;

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={id} className="bento-card">
      <h2>{title}</h2>
      {children}
    </section>
  );
}

const Code = ({ children }: { children: string }) => (
  <pre className="elevated" data-lenis-prevent-horizontal>
    <code>{children}</code>
  </pre>
);

export default function Docs() {
  const { hash } = useLocation();
  useEffect(() => {
    if (hash) document.getElementById(hash.slice(1))?.scrollIntoView();
  }, [hash]);

  const weights = TOP_WEIGHTS.map((w) => `${Math.round(w * 100)}%`).join(", ");

  return (
    <div className="dc">
      <style>{CSS}</style>
      <nav className="dc-toc" aria-label="On this page">
        {SECTIONS.map(([id, label]) => (
          <a key={id} href={`#${id}`}>{label}</a>
        ))}
      </nav>
      <div className="dc-body">
        <h1>Docs</h1>

        <Section id="install" title="Install">
          <h3>Windows</h3>
          <p>Download the file ending in <code>-setup.exe</code> and run it. Updates install from inside the app.</p>
          <p>To check the download first, compare this hash with the one on the release page:</p>
          <Code>{"Get-FileHash .\\Elodev_*-setup.exe -Algorithm SHA256"}</Code>
          <h3>Debian and Ubuntu</h3>
          <Code>{"sha256sum Elodev_*_amd64.deb\nsudo apt install ./Elodev_*_amd64.deb"}</Code>
          <p>On Linux the app tells you when a new version is out. Install it the same way. You don’t need Python: the app ships its own.</p>
        </Section>

        <Section id="claim" title="Claim your rating">
          <p>You can play offline without an account. Claiming gives you a public profile and a place on the leaderboard.</p>
          <ol>
            <li>In the desktop app, choose to claim your profile. Your browser opens this site.</li>
            <li>Sign in with GitHub or Google. The first time, your public handle is made from your GitHub username or your Google name, with a short suffix if it is taken.</li>
            <li>The browser hands a one-time code back to the app at <code>127.0.0.1</code>. The code works once and expires after a minute.</li>
            <li>The app uploads your passing solutions. The server runs each one against the tests again, and only those that pass count.</li>
          </ol>
          <p>
            If you later sign in with the other provider, you get the same profile as long as both accounts have the same verified email address, and Google
            hosts it (Gmail or Google Workspace). The app stays
            linked while you keep syncing. After a break of a month or more it may ask you to sign in again.
          </p>
          <p>If sign-in finishes but the app doesn’t react, check that it is still open, then start the claim again from the app.</p>
        </Section>

        <Section id="elo" title="How Elo works">
          <p>Your rating comes from your best solves, so it can rise but never fall. Failing or giving up costs nothing.</p>
          <ul>
            <li>You start at the level you choose on first run, or at 400 if you skip that step. This is your floor.</li>
            <li>A solve is worth the problem’s rating, plus {EASY_BONUS} if you grade it easy, plus {SKIP_BONUS} if it was a skip-ahead attempt.</li>
            <li>Each problem counts once, at its best value.</li>
            <li>Your five best solves are combined with weights of {weights}. Missing slots are filled with your floor.</li>
            <li>A <code>?</code> after the number means the rating is provisional. It goes away after {PROVISIONAL_SOLVES} different problems rated no more than {PROVISIONAL_BAND_SLACK} points below your starting level.</li>
          </ul>
          <h3>Titles</h3>
          <table>
            <thead><tr><th scope="col">Title</th><th scope="col">From</th></tr></thead>
            <tbody>
              {ELO_TITLE_THRESHOLDS.map(([title, min]) => (
                <tr key={title}><td>{title}</td><td className="mono">{min}</td></tr>
              ))}
            </tbody>
          </table>
          <h3>Skills</h3>
          <p>
            Solve {MASTERY_TARGET_MAX} different problems that use a skill to master it, or all of them if there are fewer. Passing a
            skip-ahead attempt marks that skill and everything before it as practiced.
          </p>
        </Section>

        <Section id="badges" title="GitHub badge">
          <p>Paste this into a README and replace <code>your-handle</code>:</p>
          <Code>{`[![Elodev rating](${PUBLIC_ORIGIN}${API.badge("your-handle")})](${PUBLIC_ORIGIN}/u/your-handle)`}</Code>
          <p>For a one-line version, use <code>?style=pill</code>. Badges are cached for five minutes, and GitHub may keep its own copy for longer.</p>
        </Section>

        <Section id="mcp" title="Admin MCP">
          <p>Maintainers can connect an agent to <code>{`${PUBLIC_ORIGIN}${API.mcp}`}</code> over stateless Streamable HTTP, using the admin bearer token or a Cloudflare Access service token.</p>
          <Code>{`{
  "mcpServers": {
    "elodev-admin": {
      "type": "http",
      "url": "${PUBLIC_ORIGIN}${API.mcp}",
      "headers": { "Authorization": "Bearer <ADMIN_MCP_TOKEN>" }
    }
  }
}`}</Code>
          <ul>
            <li><code>get_catalog_summary</code>: counts, active version and review backlog.</li>
            <li><code>stage_and_verify_problems</code>: checks up to 10 problems in the sandbox and queues them for review.</li>
            <li><code>manage_skills_tree</code>: adds, updates or removes a skill. Cycles and missing prerequisites are refused.</li>
            <li><code>publish_pack</code>: asks for a release. It waits for approval on the admin page unless the agent supplies the PIN and the PIN is armed.</li>
          </ul>
          <p>Five wrong PINs lock that address out for 15 minutes. Disarming the PIN sends every agent publish to the queue.</p>
        </Section>
      </div>
    </div>
  );
}
