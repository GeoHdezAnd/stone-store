/** Ejecuta el AWS CLI con argumentos en arreglo (sin shell) y devuelve la salida estándar. */
import { execFileSync } from 'node:child_process';

export function awsCli(args: string[]): string {
  return execFileSync('aws', args, { encoding: 'utf8' });
}
