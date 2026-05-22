import { WriteStream } from "fs";


export interface GitignoreTemplate {
	name: string;
	path: string;
	download_url: string;
	type: string;
	sha?: string;
}

export interface GitignoreProvider {
	getTemplates(): Promise<GitignoreTemplate[]>;
	downloadToStream(templatePath: string, writeStream: WriteStream): Promise<void>;
}

export enum GitignoreOperationType {
	Update,
	Overwrite
}

export interface GitignoreOperation {
	type: GitignoreOperationType;
	/**
	 * Path to the .gitignore file to write to
	 */
	path: string;
	/**
	 * gitignore template files to use
	 */
	templates: GitignoreTemplate[];
}
