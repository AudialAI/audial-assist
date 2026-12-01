#!/usr/bin/env bash
# Check every tracked file (and every file inside a tracked wheel or zip) and every commit message against a list of
# words that must not appear in this repository. The list is kept outside the repository (CI reads it from a secret)
# and holds one Perl regular expression per line; # starts a comment.
#
#   scripts/check-words.sh <list>
#
# A hit prints only where it is (file and line, or commit), never the word or the line, and the script exits 1.
set -euo pipefail

list="${1:?usage: scripts/check-words.sh <list>}"
[ -s "$list" ] || { echo "check-words: $list is empty" >&2; exit 2; }
cd "$(git rev-parse --show-toplevel)"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/unpacked" "$tmp/messages"

# archives: unpack each into its own folder, named after it
while IFS= read -r z; do
  d="$tmp/unpacked/$z"
  mkdir -p "$d"
  unzip -q -o "$z" -d "$d"
done < <(git ls-files -- '*.whl' '*.zip')

# commit messages: one file per commit, named after it
while IFS= read -r c; do
  git log -1 --format=%B "$c" > "$tmp/messages/$c"
done < <(git rev-list HEAD)

git ls-files -z > "$tmp/files"
perl -e '
  my ($list, $files, $tmp) = @ARGV;
  open my $fh, "<", $list or die "$list: $!";
  my @re;
  while (<$fh>) { s/#.*//; s/^\s+|\s+$//g; next unless length; push @re, qr/$_/i; }
  die "check-words: no patterns in the list\n" unless @re;
  my @paths;
  { local $/ = "\0"; open my $fl, "<", $files or die; while (my $p = <$fl>) { chomp $p; push @paths, $p; } }
  my $walk; $walk = sub { my $d = shift; opendir my $dh, $d or return;
    for my $e (grep { $_ ne "." && $_ ne ".." } readdir $dh) { my $p = "$d/$e"; -d $p ? $walk->($p) : push @paths, $p; } };
  $walk->("$tmp/unpacked"); $walk->("$tmp/messages");
  my $n = 0;
  for my $f (@paths) {
    next if -d $f || -B $f;
    open my $in, "<", $f or next;
    while (my $l = <$in>) {
      if (grep { $l =~ $_ } @re) {
        (my $where = $f) =~ s{^\Q$tmp\E/unpacked/}{}; $where =~ s{^\Q$tmp\E/messages/}{commit message of };
        print "$where:$.\n"; $n++;
      }
    }
  }
  print STDERR "check-words: $n hit(s): remove them (for a commit message, reword the commit)\n" if $n;
  exit($n ? 1 : 0);
' "$list" "$tmp/files" "$tmp"
echo "check-words: clean ($(git ls-files | wc -l | tr -d ' ') files, $(git rev-list --count HEAD) commit messages)"
