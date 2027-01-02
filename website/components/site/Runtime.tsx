import { INSTALL_CMD } from "@/lib/site";
import { CopyButton } from "./client";
import s from "./Runtime.module.css";

const COMMANDS = [
  { cmd: INSTALL_CMD, note: "Run setup with Node.js 20 or newer. Choose the global CLI for the commands below." },
  { cmd: "agentmemory connect claude-code --with-hooks", note: "Connect Claude Code over MCP and install capture hooks." },
  { cmd: "agentmemory status", note: "Check server health, memory count and active providers." },
  { cmd: "agentmemory doctor", note: "Find configuration problems and suggested fixes." },
  { cmd: "agentmemory demo --serve", note: "Optional. Add sample sessions and test recall. The demo stops any server it starts." },
];

const STACK = [
  { name: "iii engine", address: "127.0.0.1:49134", note: "Runs the workers. Setup verifies the engine checksum." },
  { name: "State worker", address: "File storage", note: "Keeps memories in the local data directory by default." },
  { name: "HTTP worker", address: ":3111", note: "Serves the REST API. Setup creates a bearer secret on first start." },
  { name: "AgentMemory worker", address: "Viewer :3113", note: "Handles capture, search and the knowledge graph." },
];

export function Runtime() {
  return (
    <section id="devex" className={`wrap ${s.runtime}`} aria-labelledby="devex-title">
      <div className={s.figure}>
        <div>
          <h2 id="devex-title">Run it locally</h2>
          <ol className={s.commands}>
            {COMMANDS.map(({ cmd, note }) => (
              <li key={cmd}>
                <CopyButton text={cmd} label={`Copy ${cmd}`} className={s.command}>
                  <code>{cmd}</code>
                </CopyButton>
                <p>{note}</p>
              </li>
            ))}
          </ol>
        </div>
        <div className={s.stack}>
          <h2>What starts on your machine</h2>
          <dl>
            {STACK.map(({ name, address, note }) => (
              <div key={name}>
                <dt>{name}<span className="mono">{address}</span></dt>
                <dd>{note}</dd>
              </div>
            ))}
          </dl>
          <p>Use <code>--instance 1</code> to run a second Worker Compose project with its own data and ports.</p>
          <p>Building from source? Try an <a href="/docs/guides/native-servers">experimental Rust or Blood server</a>, or keep Node.js and choose a <a href="/docs/resource-use#vector-scoring">vector scorer</a>. Linux hosts with NVIDIA GPUs can also run <a href="/docs/models#cuda-embeddings">CUDA embeddings</a>.</p>
        </div>
      </div>
      <ul className={s.facts}>
        <li>
          <h3>API keys</h3>
          <p>Capture, keyword search and graph search work locally without a key. Model providers are optional.</p>
        </li>
        <li>
          <h3>Background service</h3>
          <p>Follow the <a href="/docs/deployment">deployment guide</a> to keep the server running with systemd, launchd or Docker Compose.</p>
        </li>
        <li>
          <h3>Removal</h3>
          <p>Run <code>agentmemory stop</code> first. Then use <code>agentmemory remove --keep-data</code> to disconnect agents and keep your memories.</p>
        </li>
      </ul>
    </section>
  );
}
