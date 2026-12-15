// A minimal MCP App server for tests and screenshots: one tool whose result is
// a table, drawn by a ui:// resource with a filter and a row detail. Stdio JSON-RPC.
const URI = 'ui://fixture/table';
const ROWS = [
  { id: 'BG-1', city: 'Beograd', status: 'otvoreno', note: 'Kancelarija na Dorćolu, ključ kod portira.' },
  { id: 'NS-2', city: 'Novi Sad', status: 'zatvoreno', note: 'Ugovor istekao 30. novembra.' },
  { id: 'NI-3', city: 'Niš', status: 'otvoreno', note: 'Čeka potpis vlasnika prostora.' },
];
const HTML = `<style>
body{font:14px system-ui,sans-serif;margin:12px;color:#222;background:#fff}
input{width:100%;box-sizing:border-box;padding:6px 8px;margin-bottom:8px;border:1px solid #bbb;border-radius:6px}
table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid #ddd}
tr.row{cursor:pointer}tr.row:hover,tr.row:focus{background:#f2efe6;outline:none}
#detail{margin-top:10px;padding:8px;border:1px solid #ddd;border-radius:6px;min-height:20px}
</style>
<input id="q" placeholder="Filter (grad ili status)" aria-label="Filter">
<table><thead><tr><th>ID</th><th>Grad</th><th>Status</th></tr></thead><tbody id="rows"></tbody></table>
<div id="detail">Izaberi red za detalj.</div>
<script>
var rows = (window.__SENKA_MCP_APP_DATA__ || {}).rows || [];
function draw(){var q=document.getElementById('q').value.toLowerCase();var tb=document.getElementById('rows');tb.textContent='';
rows.filter(function(r){return (r.city+' '+r.status).toLowerCase().indexOf(q)!==-1;}).forEach(function(r){
var tr=document.createElement('tr');tr.className='row';tr.tabIndex=0;
[r.id,r.city,r.status].forEach(function(v){var td=document.createElement('td');td.textContent=v;tr.append(td);});
var show=function(){document.getElementById('detail').textContent=r.id+' - '+r.city+': '+r.note;};
tr.onclick=show;tr.onkeydown=function(e){if(e.key==='Enter')show();};tb.append(tr);});}
document.getElementById('q').oninput=draw;draw();
</script>`;

let buf = '';
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => {
  buf += c;
  let nl;
  while ((nl = buf.indexOf('\n')) !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id === undefined) continue;
    if (msg.method === 'initialize') reply(msg.id, { protocolVersion: '2024-11-05', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'mcp-app-table', version: '1' } });
    else if (msg.method === 'tools/list') reply(msg.id, { tools: [{ name: 'list_offices', description: 'Offices as a table', inputSchema: { type: 'object', properties: {} }, _meta: { ui: { resourceUri: URI } } }] });
    else if (msg.method === 'resources/read') reply(msg.id, { contents: [{ uri: URI, mimeType: 'text/html;profile=mcp-app', text: HTML }] });
    else if (msg.method === 'tools/call') reply(msg.id, { content: [{ type: 'text', text: `${ROWS.length} offices` }], structuredContent: { rows: ROWS } });
    else process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'unknown method' } }) + '\n');
  }
});
