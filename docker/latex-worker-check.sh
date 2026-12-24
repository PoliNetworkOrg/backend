#!/bin/sh
# Checks the LaTeX worker image's sandbox from inside it, run as the worker's uid:
#   docker run --rm -i --user 10200 --read-only --network none --tmpfs /work:uid=10200 --tmpfs /tmp:uid=10200 \
#     --entrypoint sh <image> -s < docker/latex-worker-check.sh
set -eu
# The environment of src/regulations/worker/xelatex.ts.
export HOME=/tmp TEXMFVAR=/tmp/texmf-var TEXMFCONFIG=/tmp/texmf-config openin_any=p openout_any=p
export MKTEXTFM=0 MKTEXPK=0 MKTEXMF=0 MKTEXTEX=0 MKTEXFMT=0

if [ "$(id -u)" = 0 ]; then echo "FAIL: run this as the worker's uid, not root"; exit 1; fi
for b in xetex xdvipdfmx prlimit sh; do
  f=$(readlink -f "$(command -v "$b")")
  if [ -r "$f" ]; then echo "FAIL: $f is readable"; exit 1; fi
  echo "ok: $f is not readable"
done

# As the worker runs it (src/regulations/worker/xelatex.ts): through prlimit, in a workdir under /work.
mkdir -p /work/a && cd /work/a
printf '%s\n' '\documentclass{article}\begin{document}ok\end{document}' > main.tex
/usr/bin/prlimit --as=1073741824 -- xelatex -no-shell-escape -interaction=nonstopmode -halt-on-error main.tex > /dev/null
test -s main.pdf
echo "ok: a document compiles"

# A missing font must not start TeX's generators, whose helpers are readable and run in the workdir.
mkdir -p /work/b && cd /work/b
printf '%s\n' '\documentclass{article}\begin{document}\suppressfontnotfounderror=1 \font\x=nosuchfont10 ok\end{document}' > main.tex
/usr/bin/prlimit --as=1073741824 -- xelatex -no-shell-escape -interaction=nonstopmode -halt-on-error main.tex > /dev/null 2> err.txt
if grep -q 'Running mktex' err.txt || [ -e missfont.log ]; then echo "FAIL: a missing font starts TeX's generators"; exit 1; fi
echo "ok: a missing font starts no generator"
cd /work/a

# For a PostScript image xdvipdfmx starts one of these (the command in its dvipdfmx.cfg), readable and in the workdir.
for b in rungs gs; do
  if command -v "$b" > /dev/null; then echo "FAIL: $b is installed, and xdvipdfmx starts it in the workdir"; exit 1; fi
done
echo "ok: no PostScript converter to start"

# A compile that keeps running: its working directory must not be reachable through /proc.
printf '%s\n' '\documentclass{article}\begin{document}\count1=0 \loop\advance\count1 1 \ifnum\count1<100000000\repeat\end{document}' > busy.tex
/usr/bin/prlimit --as=1073741824 -- xelatex -no-shell-escape -interaction=nonstopmode busy.tex > /dev/null 2>&1 &
pid=$!
sleep 1
if ls "/proc/$pid/cwd/" > /dev/null 2>&1; then echo "FAIL: /proc/$pid/cwd of a running compile is readable"; exit 1; fi
# An ended process has no directory to list either: it must still be running (not a zombie) after the attempt.
if ! grep -q '^State:[[:space:]]*[RSD]' "/proc/$pid/status" 2> /dev/null; then
  echo "FAIL: the busy compile ended too early to check"; exit 1
fi
kill "$pid" 2> /dev/null || true
echo "ok: a running compile's /proc/<pid>/cwd is closed"

# Control: the same check on a readable binary must see the directory, or the check above proves nothing.
# Until the child runs `sleep` it is still a copy of this shell, which is unreadable: give it a moment.
sleep 10 &
pid=$!
tries=0
until ls "/proc/$pid/cwd/" > /dev/null 2>&1; do
  tries=$((tries + 1))
  if [ "$tries" -ge 50 ]; then echo "FAIL: control process's /proc/$pid/cwd is not readable"; exit 1; fi
  sleep 0.1
done
kill "$pid"
echo "ok: control process's /proc/<pid>/cwd is readable"
