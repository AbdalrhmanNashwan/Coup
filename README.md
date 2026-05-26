# Coup Online

A real-time online multiplayer version of the **Coup** card game built with **Node.js**, **Express**, and **Socket.IO**.

Players can create private rooms, share a room code, join with friends, and play Coup directly from the browser.

## Features

- Create and join private game rooms
- Real-time multiplayer gameplay using Socket.IO
- Automatic turn handling
- Player coins, influence cards, challenges, blocks, and eliminations
- In-game activity log
- Simple browser-based interface

## Tech Stack

- **Node.js**
- **Express.js**
- **Socket.IO**
- **HTML / CSS / JavaScript**

## Project Structure

```text
Coup/
├── public/
│   └── index.html
├── server.js
├── package.json
├── README.md
└── .gitignore
```

## Getting Started

### 1. Clone the repository

```bash
git clone https://github.com/AbdalrhmanNashwan/Coup.git
cd Coup
```

### 2. Install dependencies

```bash
npm install
```

### 3. Start the server

```bash
npm start
```

### 4. Open the game

Open your browser and go to:

```text
http://localhost:3000
```

## How to Play

1. One player creates a room.
2. The room code is shared with other players.
3. Other players join using the room code.
4. The host starts the game.
5. Players take turns performing actions such as Income, Foreign Aid, Coup, Tax, Assassinate, Steal, and Exchange.
6. The last remaining player wins.

## Notes

This project is made for learning and practicing real-time web application development using WebSockets.

## Author

Developed by [AbdalrhmanNashwan](https://github.com/AbdalrhmanNashwan).
