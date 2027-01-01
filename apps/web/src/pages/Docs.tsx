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
            <li>A solve is worth the problem’s rating, plus {EASY_BONUS} only if you explicitly choose “That was easy”, plus {SKIP_BONUS} if it was a skip-ahead attempt. Next (and Ctrl+Enter) records a normal pass with no bonus.</li>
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
