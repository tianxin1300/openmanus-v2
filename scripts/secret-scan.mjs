import {readdir,readFile} from "node:fs/promises";
import {extname,join} from "node:path";
const root=process.cwd(),skip=new Set([".git","node_modules",".wrangler","dist","coverage"]);
const exts=new Set([".js",".mjs",".cjs",".ts",".tsx",".jsx",".json",".md",".yml",".yaml",".toml",".env",".txt",".sh",".html",".css"]);
const rules=[["private-key",/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],["github-token",/\bgh[pousr]_[A-Za-z0-9]{30,}\b/],["cloud-key",/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],["credential-literal",/(?:api[_-]?key|access[_-]?token|client[_-]?secret|password)\s*[:=]\s*["'][^"'\s]{16,}["']/i]];
const hits=[];
async function walk(dir){
  for(const entry of await readdir(dir,{withFileTypes:true})){
    if(entry.isDirectory()){if(!skip.has(entry.name))await walk(join(dir,entry.name));continue;}
    if(!exts.has(extname(entry.name)))continue;
    const path=join(dir,entry.name),lines=(await readFile(path,"utf8")).split(/\r?\n/);
    lines.forEach((line,i)=>rules.forEach(([name,pattern])=>{if(pattern.test(line))hits.push(path.slice(root.length+1)+":"+(i+1)+":"+name);}));
  }
}
await walk(root);
if(hits.length){hits.forEach((x)=>process.stderr.write("FAIL "+x+"\n"));process.exitCode=1;}
else process.stdout.write("PASS: no high-confidence secret patterns\n");
