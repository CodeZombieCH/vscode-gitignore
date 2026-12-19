import assert from 'assert';
import { describeLocalEdits } from '../localEdits';

suite('Overwrite preview', () => {
	test('reports additions and removals without showing contents', async () => {
		const patch = '--- a/.gitignore\n+++ b/.gitignore\n@@ -3 +3,2 @@\n---old\n+++new\n+secret';
		assert.strictEqual(await describeLocalEdits(patch), 'Saved changes relative to HEAD: +2 -1, first addition at line 3');
	});
	test('handles removal-only edits and missing changes', async () => {
		assert.strictEqual(await describeLocalEdits('@@ -1 +0,0 @@\n-removed'), 'Saved changes relative to HEAD: +0 -1');
		assert.strictEqual(await describeLocalEdits(''), undefined);
	});
});
