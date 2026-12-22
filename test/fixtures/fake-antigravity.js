// Stands in for `agy -p "/usage" --output-format json`: prints FAKE_ANTIGRAVITY, or fails when it is
// unset. Any other command line fails too.
const args = process.argv.slice(2);
if (args[0] !== '-p' || args[1] !== '/usage' || args[3] !== 'json' || !process.env.FAKE_ANTIGRAVITY) {
  console.error('secret@example.com is signed out');
  process.exit(1);
}
console.log(process.env.FAKE_ANTIGRAVITY);
