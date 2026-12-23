import {readdir,readFile} from "node:fs/promises";
import {extname,join} from "node:path";
const root=process.cwd(),exts=new Set([".js",".mjs",".cjs",".ts",".tsx",".jsx"]),skip=new Set([".git","node_modules",".wrangler","dist","coverage","integrations"]),bad=[];
async function walk(dir) {
  for(const entry of await readdir(dir,{withFileTypes:true})) {
    if(entry.isDirectory()){if(!skip.has(entry.name))await walk(join(dir,entry.name));continue;}
    if(!exts.has(extname(entry.name)))continue;
    const path=join(dir,entry.name),text=await readFile(path,"utf8");
    const lines=text?text.split(/\r?\n/).length-(text.endsWith("\n")?1:0):0;
    if(lines>500)bad.push(path.slice(root.length+1)+": "+lines);
  }
}
await walk(root);
if(bad.length){bad.forEach((x)=>process.stderr.write("FAIL "+x+"\n"));process.exitCode=1;}
else process.stdout.write("PASS: source files <= 500 lines\n");
