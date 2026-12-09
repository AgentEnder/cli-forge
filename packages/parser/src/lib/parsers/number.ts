import { Internal, NumberOptionConfig } from '../option-types';
import { isNextFlag } from '../utils/flags';
import { NoValueError } from './typings';
import { Parser } from './typings';

export const numberParser: Parser<Internal<NumberOptionConfig>> = ({
  tokens,
  attached,
}) => {
  const val = tokens.shift();
  if (val === undefined || val === '') {
    throw new NoValueError();
  }
  const num = Number(val);

  // A detached `-5` is a negative number, not a flag.
  if (!attached && isNextFlag(val) && Number.isNaN(num)) {
    tokens.unshift(val);
    throw new NoValueError();
  }
  return num;
};
