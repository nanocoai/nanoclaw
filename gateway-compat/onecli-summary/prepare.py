"""Download checksum-pinned OneCLI sources; select its pure app registry unchanged.

The summary crate is used verbatim (sources and upstream tests). From the apps
crate only the pure registry declarations and host/path lookup functions are
kept, plus inject's pure path matcher they call; OAuth, credential injection
and network code are excluded.
"""
import hashlib, json, pathlib, re, urllib.request
root=pathlib.Path(__file__).resolve().parent
manifest=json.loads((root/'upstream.json').read_text())
base=f"https://raw.githubusercontent.com/onecli/onecli/{manifest['commit']}/apps/gateway/crates/"

def fetch(name):
    data=urllib.request.urlopen(base+name).read()
    if hashlib.sha256(data).hexdigest()!=manifest['files'][name]: raise RuntimeError(f'OneCLI source checksum mismatch: {name}')
    return data.decode()

def function(text,fn):
    match=re.search(r'^(?:pub(?:\(crate\))? )?fn '+fn+r'\(',text,re.M)
    if not match: raise RuntimeError(f'OneCLI source missing function: {fn}')
    start=match.start()
    # Keep the doc comments and attributes directly above the function.
    lines=text[:start].split('\n')[:-1]
    while lines and lines[-1].lstrip().startswith(('///','#[')): lines.pop()
    start=len('\n'.join(lines))+1 if lines else 0
    brace=text.index('{',match.end());end=brace+1;depth=1
    while depth:
        if text[end]=='{':depth+=1
        if text[end]=='}':depth-=1
        end+=1
    return text[start:end]+'\n'

def write(name,text):
    target=root/'crates'/name;target.parent.mkdir(parents=True,exist_ok=True);target.write_text(text)

for name in manifest['files']:
    if name.startswith('summary/'): write(name,fetch(name))

apps=fetch('apps/src/lib.rs')
prefix=apps[:apps.index('// ── Public API')]
prefix,removed=re.subn(r'^use (?:base64::Engine|common::util::parse_jwt_exp|inject::Injection);\n','',prefix,flags=re.M)
if removed!=3: raise RuntimeError('OneCLI apps imports changed')
prefix='#![allow(dead_code)]\n'+prefix
for fn in ['all_providers','provider_for_host','path_under_prefix','provider_for_host_and_path','host_has_path_scoped_providers']:
    prefix+='\n'+function(apps,fn)
inject=fetch('inject/src/lib.rs')
prefix+='\nmod inject {\n'+''.join(function(inject,fn) for fn in ['path_matches','has_mid_path_wildcard','segment_wildcard_matches','segment_matches'])+'}\n'
write('apps/src/lib.rs',prefix)
