#!/bin/zsh
# End-to-end test of the Mac app: works in the Finder drive like a person would (new folder, new file,
# save, rename, folder rename, delete) and checks each step on the server; then changes things on the
# server as a second user and waits for Finder to show them.
#   API=https://<worker>.workers.dev TOKENS=tokens.json mac/scripts/finder-test.sh
# tokens.json: {"ruy": "<dev token>", "ana": "<dev token>"}; "ruy" must be the account the Mac app uses.
set -u
# the Finder location: ~/Library/CloudStorage/<app>-<drive name>, e.g. CompanyDrive-CompanyXDrive
D=$(ls -d ~/Library/CloudStorage/CompanyDrive-* 2>/dev/null | head -1)
[ -d "$D" ] || { echo "no Company Drive location in ~/Library/CloudStorage"; exit 1; }
T=$(python3 -c "import json;print(json.load(open('$TOKENS'))['ruy'])")
TA=$(python3 -c "import json;print(json.load(open('$TOKENS'))['ana'])")
W="Finder test $(date +%H%M%S)"
failed=0
check() { if eval "$2"; then echo "PASS  $1"; else echo "FAIL  $1"; failed=$((failed+1)); fi; }
api() {
  if [[ -n ${2:-} ]]; then curl -s -H "authorization: Bearer ${3:-$T}" -H 'content-type: application/json' -d "$2" "$API/api/v1/$1"
  else curl -s -H "authorization: Bearer ${3:-$T}" "$API/api/v1/$1"; fi
}
names() { api "files?prefix=$(python3 -c "import urllib.parse,sys;print(urllib.parse.quote(sys.argv[1]))" "$1")" | python3 -c "import json,sys;d=json.load(sys.stdin);print(' '.join(sorted([f['name'] for f in d['files']]+[f['name']+'/' for f in d['folders']])))"; }
wait_for() { for i in $(seq 1 ${2:-12}); do eval "$1" && return 0; sleep 5; done; return 1; }

mkdir "$D/$W" && echo "one" > "$D/$W/note.txt"
check "new folder and file reach the drive" "wait_for '[[ \$(names \"$W/\") == note.txt ]]'"
echo "two" >> "$D/$W/note.txt"
check "a save keeps the old version" "wait_for '[[ \$(api \"versions?path=$(python3 -c "import urllib.parse;print(urllib.parse.quote('$W/note.txt'))")\" | python3 -c \"import json,sys;print(len(json.load(sys.stdin)[\\\"versions\\\"]))\") == 1 ]]'"
touch "$D/$W/.DS_Store"
mv "$D/$W/note.txt" "$D/$W/renamed.txt"
check "rename a file" "wait_for '[[ \$(names \"$W/\") == renamed.txt ]]'"
mkdir "$D/$W/Sub" && echo "inside" > "$D/$W/Sub/x.txt"
wait_for '[[ $(names "$W/Sub/") == x.txt ]]' >/dev/null
mv "$D/$W/Sub" "$D/$W/Sub renamed"
check "rename a folder moves its files" "wait_for '[[ \$(names \"$W/Sub renamed/\") == x.txt ]]'"
check "file inside a renamed folder still opens" "[[ \$(cat \"$D/$W/Sub renamed/x.txt\" 2>/dev/null) == inside ]]"
echo "more" >> "$D/$W/Sub renamed/x.txt"
check "save inside a renamed folder" "wait_for '[[ \$(names \"$W/Sub renamed/\") == x.txt ]] && [[ \$(api \"files?prefix=$(python3 -c "import urllib.parse;print(urllib.parse.quote('$W/Sub renamed/'))")\" | python3 -c \"import json,sys;print(json.load(sys.stdin)[\\\"files\\\"][0][\\\"size\\\"])\") == 12 ]]'"
check ".DS_Store stays on the Mac" "[[ \$(names \"$W/\") != *DS_Store* ]]"

# changes made elsewhere (as ana, through the API) show up in Finder
U=$(api upload-url "{\"path\":\"$W/from-ana.txt\"}" "$TA")
curl -s -X PUT --data-binary "from ana" "$(echo $U | python3 -c 'import json,sys;print(json.load(sys.stdin)["url"])')" >/dev/null
api commit "{\"path\":\"$W/from-ana.txt\",\"uploadId\":\"$(echo $U | python3 -c 'import json,sys;print(json.load(sys.stdin)["uploadId"])')\"}" "$TA" >/dev/null
check "a file added elsewhere appears in Finder" "wait_for '[[ \$(cat \"$D/$W/from-ana.txt\" 2>/dev/null) == \"from ana\" ]]'"
api move "{\"from\":\"$W/Sub renamed/\",\"to\":\"$W/Moved by Ana/\"}" "$TA" >/dev/null
check "a folder renamed elsewhere is renamed in Finder" "wait_for '[[ -e \"$D/$W/Moved by Ana/x.txt\" && ! -e \"$D/$W/Sub renamed\" ]]'"
api delete "{\"path\":\"$W/from-ana.txt\"}" "$TA" >/dev/null
check "a file deleted elsewhere goes from Finder" "wait_for '[[ ! -e \"$D/$W/from-ana.txt\" ]]'"

rm -rf "$D/$W"
check "delete the folder: its files go to the drive's Trash" "wait_for '[[ -z \$(names \"$W/\") ]]' && api trash | grep -q \"$W/renamed.txt\""

echo; [[ $failed == 0 ]] && echo "all passed" || echo "$failed FAILED"
exit $failed
