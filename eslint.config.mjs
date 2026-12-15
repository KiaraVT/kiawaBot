export default [
    {
        languageOptions: {
            ecmaVersion: 2024,
            sourceType: "module",
            globals: {
                console: "readonly",
                process: "readonly",
                document: "readonly",
                setTimeout: "readonly",
                clearTimeout: "readonly",
                setInterval: "readonly",
                setImmediate: "readonly",
                structuredClone: "readonly",
                clearInterval: "readonly",
                Buffer: "readonly",
                URL: "readonly",
                fetch: "readonly",
                WebSocket: "readonly"
            }
        },
        rules: {
            "no-unused-vars": ["error", { "args": "after-used", "argsIgnorePattern": "^_" }],
            "no-undef": "error",
            "no-empty": "error",
            "no-prototype-builtins": "error",
            "no-redeclare": "error",
            "no-useless-escape": "error"
        }
    },
    {
        ignores: ["node_modules/", "data/", "dist/", "scratch/"]
    }
];
