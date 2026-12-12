import Jwt, { JwtPayload } from 'jsonwebtoken';
import crypto from 'crypto';
import {
    ITokenPayload,
    IVerifyTokenPayload,
    IRefreshTokenPayload,
    TokenType,
    ITokenOptions
} from './interface';
/** Who a token is issued to */
export interface TokenSubject {
    id: string;
    email: string;
    role?: number;
}
import config from '../config/env.config';

/**
 * Utility functions for token-related operations
 */
export class TokenUtils {
    /**
     * Adds specified number of days to the current date
     * @param days Number of days to add
     * @returns Future date
     */
    static addDaysToDate(days: number): Date {
        const date = new Date(Date.now());
        date.setDate(date.getDate() + days);
        return date;
    }

    /**
     * Generates a random token for additional security
     * @param length Length of the token (default: 32)
     * @returns Randomly generated token string
     */
    static generateRandomToken(length: number = 32): string {
        return crypto.randomBytes(length).toString('hex');
    }

    /**
     * Generates a random refresh token id for refresh token persistent storage
     * @returns Randomly generated token string
     */
    static generateRefreshTokenId(): string {
        return this.generateRandomToken(32);
    }

    static getRefreshTokenExpiry(days: number = 7): Date {
        return this.addDaysToDate(days);
    }
}

/**
 * Represents a token management class with advanced features
 */
class Token {
    private readonly token: string;

    /**
     * Creates an instance of Token
     * @param token Optional existing token
     */
    constructor(token?: string) {
        this.token = token || '';
    }

    /**
     * Creates an access token for user authentication
     * @param user User object to generate token for
     * @param options Token creation options
     * @returns Generated JWT token
     */
    createToken(
        user: TokenSubject,
        options: ITokenOptions = {
            type: TokenType.ACCESS,
            expiresIn: '168h'
        }
    ): string {
        const { type = TokenType.ACCESS, expiresIn = '15m', rememberMe, sessionStartedAt, client, passwordFingerprint } = options;

        const payload: ITokenPayload = {
            userId: user?.id,
            email: user?.email,
            role: user?.role,
            ...(passwordFingerprint ? { pfp: passwordFingerprint } : {}),
        };

        // Add tokenId to refresh token payload
        if (type === TokenType.REFRESH) {
            const refreshPayload: IRefreshTokenPayload = {
                ...payload,
                tokenId: TokenUtils.generateRefreshTokenId(),
                ...(rememberMe !== undefined ? { rememberMe } : {}),
                ...(sessionStartedAt !== undefined ? { sessionStartedAt } : {}),
                ...(client ? { client } : {}),
            };
            return Jwt.sign(
                {
                    data: refreshPayload,
                    type
                },
                this.getSecretKey(),
                {
                    expiresIn,
                    algorithm: 'HS256'
                }
            );
        }

        return Jwt.sign(
            {
                data: payload,
                type
            },
            this.getSecretKey(),
            {
                expiresIn,
                algorithm: 'HS256'
            }
        );
    }

    /**
     * Creates a verification token
     * @param user User details for verification
     * @returns Verification JWT token
     */
    createVerifyToken(user: {
        userId: string;
        email: string;
        username: string;
        role: number;
    }): string {
        const payload: IVerifyTokenPayload = {
            ...user,
            date: TokenUtils.addDaysToDate(3)
        };

        return Jwt.sign(
            {
                data: payload,
                type: TokenType.VERIFY
            },
            this.getSecretKey(),
            {
                expiresIn: '72h',
                algorithm: 'HS256'
            }
        );
    }



    /**
     * Verifies the JWT token
     * @param ignoreExpiration Whether to ignore token expiration
     * @returns Decoded token payload
     */
    async verifyToken(ignoreExpiration: boolean = false): Promise<JwtPayload> {
        return new Promise((resolve, reject) => {
            Jwt.verify(
                this.token,
                this.getSecretKey(),
                {
                    ignoreExpiration,
                    algorithms: ['HS256']
                },
                (err, decoded) => {
                    if (err) {
                        reject({
                            state: 2,
                            error: err,
                            message: 'Token verification failed'
                        });
                    } else {
                        resolve(decoded as JwtPayload);
                    }
                }
            );
        });
    }

    /**
     * Retrieves the JWT signing/verifying secret.
     * The secret is validated for presence and minimum strength at application
     * boot in `env.config.ts`, so by the time this runs it is guaranteed to exist.
     */
    private getSecretKey(): string {
        return config.JWT_SECRET;
    }
}

/**
 * Builder class for creating Token instances
 */
class TokenBuilder {
    private token?: string;

    /**
     * Sets the token for the builder
     * @param token Token string
     * @returns TokenBuilder instance
     */
    setToken(token: string): TokenBuilder {
        this.token = token;
        return this;
    }

    /**
     * Builds and returns a Token instance
     * @returns Token instance
     */
    build(): Token {
        return new Token(this.token);
    }
}

export default TokenBuilder;