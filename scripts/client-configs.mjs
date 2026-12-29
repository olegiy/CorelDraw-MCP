import { mkdirSync, writeFileSync, realpathSync, mkdtempSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const command = realpathSync(process.execPath);
const args = [realpathSync('dist/index.js')];
const env = { CORELDRAW_MCP_CSHARP_WORKER: realpathSync('worker/CorelMcp.Worker/bin/Release/net10.0-windows/CorelMcp.Worker.exe'),
  CORELDRAW_MCP_EXECUTION_MODE: 'csharp' };
const transport = new StdioClientTransport({command, args, env:{...process.env,...env}, stderr:'inherit'});
const client = new Client({name:'corel-client-check',version:'1.0.0'});
try {
  await client.connect(transport);
  const {tools} = await client.listTools();
  for (const name of ['corel_guide','corel_status','corel_preview','corel_analyze_cdr','corel_get_job'])
    if (!tools.some(t => t.name === name)) throw Error('Нет инструмента ' + name);
  console.log('Проверено подключение stdio. Инструментов — ' + tools.length);
} finally { await client.close(); }
const root = resolve('artifacts');
mkdirSync(root, {recursive:true});
const out = mkdtempSync(join(root, 'clients-'));
function save(name, value) {
  writeFileSync(join(out,name), typeof value === 'string' ? value : JSON.stringify(value,null,2), {flag:'wx'});
}
save('cline.json',{mcpServers:{coreldraw:{type:'stdio',command,args,env,disabled:false,autoApprove:[]}}});
save('kilo.jsonc',{mcp:{coreldraw:{type:'local',command:[command,...args],environment:env,enabled:true}}});
save('codex.toml', ['[mcp_servers.coreldraw]', 'command = '+JSON.stringify(command),
  'args = '+JSON.stringify(args), '', '[mcp_servers.coreldraw.env]',
  ...Object.entries(env).map(([k,v])=> k+' = '+JSON.stringify(v)), ''].join('\n'));
console.log('Примеры настроек — ' + out);
