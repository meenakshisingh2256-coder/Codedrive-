# CodeDrive Starter

CodeDrive is a final-year project MVP for a collaborative coding room.

This starter includes:

- React + JavaScript frontend
- Monaco code editor
- Four languages: JavaScript, Python, Java, C++
- In-app code execution through our own local backend runner
- Socket.io room chat
- Simple live code sharing
- Last edited line tracking

## How To Run

Install Node.js first: https://nodejs.org

Then open two terminals.

Terminal 1:

```bash
cd server
npm install
npm run dev
```

Terminal 2:

```bash
cd client
npm install
npm run dev
```

Open the frontend URL shown by Vite, usually:

```txt
http://localhost:5173
```

Open the same URL in two browser tabs and use the same room id to test collaboration.

## Learning Order

1. Read `client/src/App.jsx`
2. Read `client/src/socket.js`
3. Read `server/src/index.js`
4. Run the app
5. Change one small thing at a time

## Code Execution

The backend does not call an external code execution API. It creates a temporary folder for each run, writes the submitted code into a file, runs the correct local command, captures output/errors, applies a timeout, and deletes the temporary folder.

Supported commands:

- JavaScript: `node main.js`
- Python: `python main.py`
- Java: `javac Main.java`, then `java Main`
- C++: `g++ main.cpp -o main.exe`, then `main.exe`

## Important Note

This starter uses simple socket-based code sharing. For a stronger final project, replace the code sync part with Yjs + y-monaco after you understand this version.
