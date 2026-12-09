import { UnknownOptionConfig } from '../option-types';

export type ParserContext<TConfig extends UnknownOptionConfig> = {
  config: TConfig;
  tokens: string[];
  current?: any;
  providedFlag?: string;

  /**
   * The first token was attached to the flag (`--foo=-x`, `-f-x`), so it is a
   * value even when it starts with a dash.
   */
  attached?: boolean;
};
export type Parser<TConfig extends UnknownOptionConfig, T = any> = (
  input: ParserContext<TConfig>
) => T;
export class NoValueError extends Error {
  constructor() {
    super('Expected a value');
  }
}
