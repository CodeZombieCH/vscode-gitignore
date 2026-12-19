export async function describeLocalEdits(patch: string): Promise<string | undefined> {
	const { patchCoordinates } = await import('@mattbusel/throng-review/coordinates');
	let additions = 0;
	let deletions = 0;
	let firstAddition: number | undefined;
	for (const row of patchCoordinates(patch)) {
		if (row.type === 'added') {
			additions++;
			firstAddition ??= row.newLine;
		} else if (row.type === 'removed') {
			deletions++;
		}
	}
	if (!additions && !deletions) {
		return undefined;
	}
	const location = firstAddition ? `, first addition at line ${firstAddition}` : '';
	return `Saved changes relative to HEAD: +${additions} -${deletions}${location}`;
}
