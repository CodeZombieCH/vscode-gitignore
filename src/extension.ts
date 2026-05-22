import * as vscode from 'vscode';
import * as fs from 'fs';
import { dirname, join as joinPath } from 'path';

import { Cache } from './cache';
import { GitignoreTemplate, GitignoreOperation, GitignoreOperationType, GitignoreProvider } from './interfaces';
import { GithubGitignoreRepositoryProvider } from './providers/github-gitignore-repository';
import { AuthenticationCancellationError, GithubContext, GithubSession } from './github/session';
import { GithubApiRateLimitReachedError } from './github/client';


class CancellationError extends Error {

}

interface GitignoreQuickPickItem extends vscode.QuickPickItem {
	template: GitignoreTemplate;
}

export interface GitignoreTemplateContent {
	template: GitignoreTemplate;
	content: string;
}

export interface GitignoreFileState {
	customContent: string;
	templateIds: Set<string>;
}

const separator = '# ----------------------------------------------------------------------';
const customRulesHeader = '# Custom ignore rules';
const templatesHeader = '# GitHub gitignore templates';
const templateHeaderPrefix = '# Template: ';
const templateSourcePrefix = '# Source: github/gitignore/';
const templateStartPrefix = '# >>> vscode-gitignore template: ';
const templateSummaryPrefix = '# Templates: ';
const customRulesInstruction = '# Add project-specific ignore rules in this section. The extension preserves this content.';
const legacyCustomRulesHeader = '# === vscode-gitignore custom rules ===';
const legacyTemplatesHeader = '# === vscode-gitignore templates ===';


// Initialize cache
// The cache is the only instance shared across the whole lifetime of the extension
// Everything else should be scoped to the invocation of a command
const cache = createCache();
// NOOP: Silence stupid eslint
createNeverUsedCache();

function createCache() : Cache {
	const config = vscode.workspace.getConfiguration('gitignore');

	const cacheExpirationInterval = config.get('cacheExpirationInterval', 3600);
	console.log(`vscode-gitignore: creating cache with cacheExpirationInterval: ${cacheExpirationInterval}`);

	return new Cache(cacheExpirationInterval);
}

/**
 * Create a cache that never caches, used for testing only
 * @returns
 */
function createNeverUsedCache() : Cache {
	const cacheExpirationInterval = 0;
	console.log(`vscode-gitignore: creating cache with cacheExpirationInterval: ${cacheExpirationInterval}`);

	return new Cache(cacheExpirationInterval);
}

/**
 * Resolves the workspace folder by
 * - using the single opened workspace
 * - prompting for the workspace to use when multiple workspaces are open
 */
async function resolveWorkspaceFolderPath() {
	const folders = vscode.workspace.workspaceFolders;
	// folders being falsy can have two reasons:
	// 1. no folder (workspace) open
	//    --> should never be the case as already handled before
	// 2. the version of vscode does not support the workspaces
	//    --> should never be the case as we require a vscode with support for it
	if (!folders) {
		throw new CancellationError();
	}
	else if (folders.length === 1) {
		return folders[0].uri.fsPath;
	}
	else {
		const folder = await vscode.window.showWorkspaceFolderPick();
		if (!folder) {
			throw new CancellationError();
		}
		return folder.uri.fsPath;
	}
}

function checkIfFileExists(path: string) {
	return new Promise<boolean>((resolve) => {
		fs.stat(path, (err) => {
			if (err) {
				// File does not exists
				return resolve(false);
			}
			return resolve(true);
		});
	});
}

export async function downloadGitignoreFile(gitignoreRepository: GitignoreProvider, operation: GitignoreOperation) {
	const existingContent = await readFileIfExists(operation.path);
	const templateContents = await downloadTemplateContents(gitignoreRepository, operation.templates, dirname(operation.path));
	const state = getGitignoreFileState(existingContent, templateContents);
	const content = renderGitignoreFile(state.customContent, templateContents);

	try {
		await fs.promises.writeFile(operation.path, content, {encoding: 'utf8'});
	}
	catch(error) {
		// Delete the .gitignore file if we created it
		if(operation.type === GitignoreOperationType.Overwrite) {
			fs.unlink(operation.path, err => {
				if(err) {
					console.error(`vscode-gitignore: ${err.message}`);
				}
			});
		}
		throw error;
	}
}

async function readFileIfExists(path: string): Promise<string> {
	if (!await checkIfFileExists(path)) {
		return '';
	}
	return fs.promises.readFile(path, {encoding: 'utf8'});
}

function normalizeLineEndings(content: string) {
	return content.replace(/\r\n?/g, '\n');
}

async function downloadTemplateContent(gitignoreRepository: GitignoreProvider, template: GitignoreTemplate, directory: string): Promise<GitignoreTemplateContent> {
	const tempFileName = `.gitignore-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`;
	const tempPath = joinPath(directory, tempFileName);
	const fileStream = fs.createWriteStream(tempPath, { flags: 'w' });

	try {
		await gitignoreRepository.downloadToStream(template.path, fileStream);
		const content = await fs.promises.readFile(tempPath, {encoding: 'utf8'});
		return { template, content: normalizeLineEndings(content).trimEnd() };
	}
	finally {
		await fs.promises.rm(tempPath, { force: true });
	}
}

async function downloadTemplateContents(gitignoreRepository: GitignoreProvider, templates: GitignoreTemplate[], directory: string): Promise<GitignoreTemplateContent[]> {
	const contents: GitignoreTemplateContent[] = [];
	const queue = sortTemplates(templates);
	const workerCount = Math.min(6, queue.length);
	const workers = Array.from({length: workerCount}, async () => {
		let template = queue.shift();
		while (template) {
			contents.push(await downloadTemplateContent(gitignoreRepository, template, directory));
			template = queue.shift();
		}
	});

	await Promise.all(workers);
	return contents.sort((a, b) => compareTemplates(a.template, b.template));
}

function compareTemplates(a: GitignoreTemplate, b: GitignoreTemplate) {
	const nameComparison = a.name.localeCompare(b.name);
	if (nameComparison !== 0) {
		return nameComparison;
	}
	return a.path.localeCompare(b.path);
}

function sortTemplates<T extends GitignoreTemplate>(templates: T[]): T[] {
	return [...templates].sort(compareTemplates);
}

function getTemplateId(template: GitignoreTemplate) {
	return template.path || template.name;
}

function getTemplateMarkerNames(content: string) {
	const names = new Set<string>();
	for (const line of normalizeLineEndings(content).split('\n')) {
		if (line.startsWith(templateStartPrefix)) {
			names.add(line.slice(templateStartPrefix.length).trim());
		}
	}
	return names;
}

function getTemplateMarkerIds(content: string) {
	const ids = new Set<string>();
	for (const line of normalizeLineEndings(content).split('\n')) {
		if (line.startsWith(templateSourcePrefix)) {
			ids.add(line.slice(templateSourcePrefix.length).trim());
		}
	}
	return ids;
}

function stripLegacyTemplateContent(customContent: string, templateContents: GitignoreTemplateContent[]) {
	let nextContent = normalizeLineEndings(customContent);
	for (const templateContent of templateContents) {
		const content = templateContent.content.trim();
		if (content.length > 0) {
			nextContent = nextContent.replace(content, '');
		}
	}
	return nextContent.replace(/\n{3,}/g, '\n\n').trim();
}

function getManagedCustomContent(content: string) {
	const normalizedContent = normalizeLineEndings(content);
	const headerPair = [
		{ custom: customRulesHeader, templates: templatesHeader },
		{ custom: legacyCustomRulesHeader, templates: legacyTemplatesHeader }
	].find(headers => {
		const customStart = normalizedContent.indexOf(headers.custom);
		const templateStart = normalizedContent.indexOf(headers.templates);
		return customStart !== -1 && templateStart !== -1 && templateStart > customStart;
	});

	if (!headerPair) {
		return undefined;
	}

	const customStart = normalizedContent.indexOf(headerPair.custom);
	const templateStart = normalizedContent.indexOf(headerPair.templates);

	return normalizedContent
		.slice(customStart + headerPair.custom.length, templateStart)
		.replace(/^\n/, '')
		.replace(new RegExp(`^${separator}\\n?`), '')
		.replace(customRulesInstruction, '')
		.trim();
}

export function getGitignoreFileState(content: string, templateContents: GitignoreTemplateContent[]): GitignoreFileState {
	const normalizedContent = normalizeLineEndings(content);
	const managedCustomContent = getManagedCustomContent(normalizedContent);
	const legacyTemplateNames = getTemplateMarkerNames(normalizedContent);
	const templateIds = getTemplateMarkerIds(normalizedContent);
	for (const templateName of legacyTemplateNames) {
		templateIds.add(templateName);
	}
	const detectedTemplateContents = templateContents.filter(templateContent => {
		const templateContentText = templateContent.content.trim();
		return templateIds.has(getTemplateId(templateContent.template)) ||
			legacyTemplateNames.has(templateContent.template.name) ||
			(templateContentText.length > 0 && normalizedContent.includes(templateContentText));
	});

	for (const templateContent of detectedTemplateContents) {
		templateIds.add(getTemplateId(templateContent.template));
	}

	const customContent = managedCustomContent ?? stripLegacyTemplateContent(normalizedContent, detectedTemplateContents);
	return { customContent, templateIds };
}

export function renderGitignoreFile(customContent: string, templateContents: GitignoreTemplateContent[]) {
	const custom = customContent.trim();
	const sortedTemplateContents = [...templateContents].sort((a, b) => compareTemplates(a.template, b.template));
	const templateNames = sortedTemplateContents.map(templateContent => templateContent.template.name).join(', ') || 'none';
	const parts = [
		separator,
		customRulesHeader,
		separator,
		customRulesInstruction,
		custom,
		'',
		separator,
		templatesHeader,
		`${templateSummaryPrefix}${templateNames}`,
		separator
	].filter((part, index) => index !== 4 || part.length > 0);

	for (const templateContent of sortedTemplateContents) {
		parts.push(
			'',
			separator,
			`${templateHeaderPrefix}${templateContent.template.name}`,
			`${templateSourcePrefix}${getTemplateId(templateContent.template)}`,
			separator,
			templateContent.content.trim()
		);
	}

	return `${parts.join('\n')}\n`;
}

async function promptForTemplates(items: GitignoreQuickPickItem[], selectedTemplateIds: Set<string>): Promise<GitignoreTemplate[]> {
	return new Promise((resolve, reject) => {
		const quickPick = vscode.window.createQuickPick<GitignoreQuickPickItem>();
		quickPick.items = items;
		quickPick.canSelectMany = true;
		quickPick.matchOnDescription = true;
		quickPick.placeholder = 'Select .gitignore templates';
		quickPick.selectedItems = items.filter(item => selectedTemplateIds.has(getTemplateId(item.template)) || selectedTemplateIds.has(item.template.name));

		quickPick.onDidAccept(() => {
			const selectedItems = [...quickPick.selectedItems];
			quickPick.hide();
			resolve(selectedItems.map(item => item.template));
		});
		quickPick.onDidHide(() => {
			quickPick.dispose();
			reject(new CancellationError());
		});
		quickPick.show();
	});
}

function showSuccessMessage(operation: GitignoreOperation) {
	switch (operation.type) {
		case GitignoreOperationType.Update:
			return vscode.window.showInformationMessage('Updated the existing .gitignore in the project root');
		case GitignoreOperationType.Overwrite:
			return vscode.window.showInformationMessage('Created .gitignore file in the project root');
		default:
			throw new Error('Unsupported operation');
	}
}

export function activate(context: vscode.ExtensionContext) {
	console.log('vscode-gitignore: extension activated');

	const githubContext = new GithubContext();

	const disposable = vscode.commands.registerCommand('gitignore.addgitignore', async () => {
		const githubSession = new GithubSession(githubContext);

		try {
			// Check if workspace open
			if (!vscode.workspace.workspaceFolders) {
				await vscode.window.showErrorMessage('No workspace/directory open');
				return;
			}

			// Create gitignore repository provider
			const gitignoreRepository: GitignoreProvider = new GithubGitignoreRepositoryProvider(cache, githubSession);

			// Load templates
			const templates = await gitignoreRepository.getTemplates();

			// Resolve the path to the folder where we should write the gitignore file
			const workspacePath = await resolveWorkspaceFolderPath();
			const gitignorePath = joinPath(workspacePath, '.gitignore');
			const exists = await checkIfFileExists(gitignorePath);
			const existingContent = await readFileIfExists(gitignorePath);
			const existingTemplateContents = exists && getTemplateMarkerNames(existingContent).size < 1 && getTemplateMarkerIds(existingContent).size < 1
				? await downloadTemplateContents(gitignoreRepository, templates, workspacePath)
				: [];
			const existingState = getGitignoreFileState(existingContent, existingTemplateContents);

			// Let the user pick a gitignore file
			const items = sortTemplates(templates).map(t => <GitignoreQuickPickItem>{
				label: t.name,
				description: t.path,
				url: t.download_url,
				template: t
			});
			const selectedTemplates = await promptForTemplates(items, existingState.templateIds);

			// Check if the user picked up a gitignore file fetched from Github
			if (selectedTemplates.length < 1) {
				throw new CancellationError();
			}

			// Calculate operation
			console.log(`vscode-gitignore: update gitignore for directory: ${workspacePath}`);
			const operation = <GitignoreOperation>{
				path: gitignorePath,
				templates: sortTemplates(selectedTemplates),
				type: exists ? GitignoreOperationType.Update : GitignoreOperationType.Overwrite
			};

			// Store the file on file system
			await downloadGitignoreFile(gitignoreRepository, operation);

			// Show success message
			await showSuccessMessage(operation);
		}
		catch (error) {
			if (error instanceof CancellationError) {
				console.info('vscode-gitignore: command cancelled');
				return;
			}
			else if (error instanceof GithubApiRateLimitReachedError) {
				console.error('vscode-gitignore: GitHub API rate limit reached');

				// In case we are already authenticated, there is no other way to continue
				// => fail with error message
				if (await githubSession.isAuthenticated()) {
					await vscode.window.showErrorMessage('GitHub API rate limit reached');
					return;
				}

				// In case we are not authenticated yet, we can continue by trying to authenticate
				try {
					const token = await githubSession.tryGetGithubToken();
					if(token) {
						console.info('vscode-gitignore: acquiring GitHub access token succeeded');
						await vscode.window.showInformationMessage('Acquired GitHub access token. Please try again.');
					}
					else {
						console.error('vscode-gitignore: acquiring GitHub access token failed');
						await vscode.window.showErrorMessage('Acquiring GitHub access token failed');
					}
				}
				catch(error) {
					if (error instanceof CancellationError) {
						console.info('vscode-gitignore: command cancelled');
					}
					else if (error instanceof AuthenticationCancellationError) {
						console.info('vscode-gitignore: acquiring GitHub access token cancelled');
					}
					else {
						console.error('vscode-gitignore: ', error);
						await vscode.window.showErrorMessage(String(error));
					}
				}
			}
			else {
				console.error('vscode-gitignore: ', error);
				await vscode.window.showErrorMessage(String(error));
			}
		}
	});

	context.subscriptions.push(disposable);
}

// this method is called when your extension is deactivated
export function deactivate() {
	console.log('vscode-gitignore: extension is now deactivated!');
}
