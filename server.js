const express = require('express');
const http = require('http');
const socketIO = require('socket.io');
const path = require('path');
const multer = require('multer');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
require('dotenv').config();

const app = express();
const server = http.createServer(app);
const io = socketIO(server, {
  cors: { origin: "*", methods: ["GET", "POST"] }
});

app.use(express.json());
app.use(express.static('public'));
app.use('/uploads', express.static('uploads'));

// Create directories
['data', 'uploads', 'uploads/tracks'].forEach(dir => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

// Data files
const dataFiles = {
  users: './data/users.json',
  songs: './data/songs.json'
};

// Initialize data files if they don't exist
if (!fs.existsSync(dataFiles.users)) {
  fs.writeFileSync(dataFiles.users, JSON.stringify({}));
}
if (!fs.existsSync(dataFiles.songs)) {
  fs.writeFileSync(dataFiles.songs, JSON.stringify({}));
}

const readData = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file));
  } catch (e) {
    return {};
  }
};

const writeData = (file, data) => {
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
};

// Multer config with increased limits
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, 'uploads/tracks/'),
  filename: (req, file, cb) => cb(null, `${Date.now()}-${uuidv4()}${path.extname(file.originalname)}`)
});

const upload = multer({ 
  storage, 
  limits: { fileSize: 100 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowedTypes = ['audio/mpeg', 'audio/wav', 'audio/webm', 'audio/mp4', 'audio/mp3', 'audio/x-m4a'];
    if (allowedTypes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Invalid audio format'));
    }
  }
});

// Auth middleware
const authenticateToken = (req, res, next) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  if (!token) {
    return res.status(401).json({ error: 'No token provided' });
  }
  jwt.verify(token, process.env.JWT_SECRET || 'trackstars-secret-key', (err, user) => {
    if (err) {
      return res.status(403).json({ error: 'Invalid token' });
    }
    req.user = user;
    next();
  });
};

// ============= AUTH ROUTES =============
app.post('/api/register', async (req, res) => {
  const { username, email, password } = req.body;
  
  if (!username || !email || !password) {
    return res.status(400).json({ error: 'All fields required' });
  }
  
  const users = readData(dataFiles.users);
  
  if (users[username]) {
    return res.status(400).json({ error: 'Username already exists' });
  }
  
  if (password.length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters' });
  }
  
  users[username] = {
    username,
    email,
    password: await bcrypt.hash(password, 10),
    followers: [],
    following: [],
    contributedTo: [],
    createdAt: Date.now()
  };
  
  writeData(dataFiles.users, users);
  const token = jwt.sign({ username }, process.env.JWT_SECRET || 'trackstars-secret-key');
  res.json({ 
    token, 
    user: { 
      username, 
      email, 
      followers: [], 
      following: [],
      contributedTo: []
    } 
  });
});

app.post('/api/login', async (req, res) => {
  const { username, password } = req.body;
  const users = readData(dataFiles.users);
  const user = users[username];
  
  if (!user) {
    return res.status(401).json({ error: 'User not found' });
  }
  
  if (!await bcrypt.compare(password, user.password)) {
    return res.status(401).json({ error: 'Invalid password' });
  }
  
  const token = jwt.sign({ username }, process.env.JWT_SECRET || 'trackstars-secret-key');
  res.json({ 
    token, 
    user: { 
      username, 
      email: user.email, 
      followers: user.followers || [],
      following: user.following || [],
      contributedTo: user.contributedTo || []
    } 
  });
});

// ============= SONG ROUTES =============
app.get('/api/songs', (req, res) => {
  const songs = readData(dataFiles.songs);
  const songList = Object.values(songs).map(song => ({
    id: song.id,
    title: song.title,
    creator: song.creator,
    bpm: song.bpm || 120,
    trackCount: (song.tracks || []).length,
    totalContributors: (song.tracks || []).length,
    upvotes: song.upvotes || 0,
    createdAt: song.createdAt,
    isFeatured: song.isFeatured || false,
    genre: song.genre || 'Electronic'
  }));
  
  songList.sort((a, b) => {
    if (a.isFeatured && !b.isFeatured) return -1;
    if (!a.isFeatured && b.isFeatured) return 1;
    return b.createdAt - a.createdAt;
  });
  
  res.json(songList);
});

app.get('/api/songs/:id', (req, res) => {
  const songs = readData(dataFiles.songs);
  const song = songs[req.params.id];
  if (!song) {
    return res.status(404).json({ error: 'Song not found' });
  }
  
  if (!song.tracks) song.tracks = [];
  if (!song.comments) song.comments = [];
  if (!song.voters) song.voters = {};
  if (song.upvotes === undefined) song.upvotes = 0;
  
  res.json(song);
});

app.post('/api/songs', authenticateToken, (req, res) => {
  const { title, bpm = 120, genre = 'Electronic' } = req.body;
  
  if (!title) {
    return res.status(400).json({ error: 'Title required' });
  }
  
  const songs = readData(dataFiles.songs);
  
  const songId = uuidv4();
  const newSong = {
    id: songId,
    title,
    creator: req.user.username,
    bpm: parseInt(bpm),
    genre: genre,
    createdAt: Date.now(),
    tracks: [],
    upvotes: 0,
    voters: {},
    comments: [],
    isPlaying: false,
    currentPosition: 0,
    duration: 0,
    isFeatured: false
  };
  
  songs[songId] = newSong;
  writeData(dataFiles.songs, songs);
  
  const users = readData(dataFiles.users);
  if (users[req.user.username]) {
    if (!users[req.user.username].contributedTo) users[req.user.username].contributedTo = [];
    users[req.user.username].contributedTo.push(songId);
    writeData(dataFiles.users, users);
  }
  
  io.emit('song-created', newSong);
  res.json(newSong);
});

// Add track to song
app.post('/api/songs/:id/track', authenticateToken, upload.single('audio'), (req, res) => {
  console.log('Upload request for song:', req.params.id, 'User:', req.user.username);
  
  const songs = readData(dataFiles.songs);
  const song = songs[req.params.id];
  
  if (!song) {
    return res.status(404).json({ error: 'Song not found' });
  }
  
  if (!song.tracks) song.tracks = [];
  
  const userAlreadyContributed = song.tracks.some(track => track.username === req.user.username);
  if (userAlreadyContributed) {
    return res.status(400).json({ error: 'You already added a track to this song!' });
  }
  
  if (!req.file) {
    return res.status(400).json({ error: 'No audio file uploaded' });
  }
  
  const newTrack = {
    id: uuidv4(),
    username: req.user.username,
    audioUrl: `/uploads/tracks/${req.file.filename}`,
    uploadedAt: Date.now(),
    volume: 0.8,
    muted: false,
    solo: false,
    votes: 0,
    voters: {}
  };
  
  song.tracks.push(newTrack);
  
  if (song.tracks.length === 1) {
    song.duration = 60;
  }
  
  writeData(dataFiles.songs, songs);
  
  const users = readData(dataFiles.users);
  if (users[req.user.username]) {
    if (!users[req.user.username].contributedTo) users[req.user.username].contributedTo = [];
    if (!users[req.user.username].contributedTo.includes(song.id)) {
      users[req.user.username].contributedTo.push(song.id);
      writeData(dataFiles.users, users);
    }
  }
  
  io.to(song.id).emit('track-added', { songId: song.id, track: newTrack });
  res.json(newTrack);
});

// Delete user's own track
app.delete('/api/songs/:songId/track/:trackId', authenticateToken, (req, res) => {
  const songs = readData(dataFiles.songs);
  const song = songs[req.params.songId];
  
  if (!song) {
    return res.status(404).json({ error: 'Song not found' });
  }
  
  if (!song.tracks) song.tracks = [];
  
  const trackIndex = song.tracks.findIndex(t => t.id === req.params.trackId);
  if (trackIndex === -1) {
    return res.status(404).json({ error: 'Track not found' });
  }
  
  const track = song.tracks[trackIndex];
  
  if (track.username !== req.user.username) {
    return res.status(403).json({ error: 'You can only delete your own tracks' });
  }
  
  song.tracks.splice(trackIndex, 1);
  
  const users = readData(dataFiles.users);
  if (users[req.user.username] && users[req.user.username].contributedTo) {
    const songIndex = users[req.user.username].contributedTo.indexOf(song.id);
    if (songIndex !== -1) {
      users[req.user.username].contributedTo.splice(songIndex, 1);
      writeData(dataFiles.users, users);
    }
  }
  
  writeData(dataFiles.songs, songs);
  
  io.to(song.id).emit('track-deleted', { 
    songId: song.id, 
    trackId: req.params.trackId,
    username: req.user.username 
  });
  
  res.json({ success: true, message: 'Track deleted successfully' });
});

// Update track state
app.put('/api/songs/:songId/track/:trackId', authenticateToken, (req, res) => {
  const songs = readData(dataFiles.songs);
  const song = songs[req.params.songId];
  if (!song) {
    return res.status(404).json({ error: 'Song not found' });
  }
  
  if (!song.tracks) song.tracks = [];
  
  const trackIndex = song.tracks.findIndex(t => t.id === req.params.trackId);
  if (trackIndex === -1) {
    return res.status(404).json({ error: 'Track not found' });
  }
  
  const { volume, muted, solo } = req.body;
  if (volume !== undefined) song.tracks[trackIndex].volume = volume;
  if (muted !== undefined) song.tracks[trackIndex].muted = muted;
  if (solo !== undefined) song.tracks[trackIndex].solo = solo;
  
  writeData(dataFiles.songs, songs);
  io.to(song.id).emit('track-updated', { 
    songId: song.id, 
    trackId: req.params.trackId, 
    updates: { volume, muted, solo } 
  });
  res.json(song.tracks[trackIndex]);
});

// Vote on track
app.post('/api/songs/:songId/track/:trackId/vote', authenticateToken, (req, res) => {
  const songs = readData(dataFiles.songs);
  const song = songs[req.params.songId];
  if (!song) {
    return res.status(404).json({ error: 'Song not found' });
  }
  
  if (!song.tracks) song.tracks = [];
  
  const trackIndex = song.tracks.findIndex(t => t.id === req.params.trackId);
  if (trackIndex === -1) {
    return res.status(404).json({ error: 'Track not found' });
  }
  
  const { vote } = req.body;
  const voter = req.user.username;
  const track = song.tracks[trackIndex];
  
  if (!track.voters) track.voters = {};
  
  if (track.voters[voter]) {
    if (track.voters[voter] === 'up') track.votes--;
    else track.votes++;
  }
  
  if (vote === 'up') {
    track.votes++;
    track.voters[voter] = 'up';
  } else if (vote === 'down') {
    track.votes--;
    track.voters[voter] = 'down';
  }
  
  writeData(dataFiles.songs, songs);
  io.to(song.id).emit('track-voted', { 
    songId: song.id, 
    trackId: req.params.trackId, 
    votes: track.votes 
  });
  res.json({ votes: track.votes });
});

// Add comment
app.post('/api/songs/:id/comment', authenticateToken, (req, res) => {
  const songs = readData(dataFiles.songs);
  const song = songs[req.params.id];
  if (!song) {
    return res.status(404).json({ error: 'Song not found' });
  }
  
  if (!song.comments) song.comments = [];
  
  const comment = {
    id: uuidv4(),
    username: req.user.username,
    text: req.body.text,
    createdAt: Date.now()
  };
  
  song.comments.push(comment);
  writeData(dataFiles.songs, songs);
  io.to(song.id).emit('new-comment', comment);
  res.json(comment);
});

// ============= SOCKET.IO =============
io.on('connection', (socket) => {
  console.log('User connected:', socket.id);
  
  socket.on('join-song', (songId) => {
    socket.join(songId);
    socket.songRoom = songId;
    console.log(`Socket ${socket.id} joined song ${songId}`);
    
    const songs = readData(dataFiles.songs);
    const song = songs[songId];
    if (song) {
      socket.emit('transport-state', {
        isPlaying: song.isPlaying || false,
        position: song.currentPosition || 0,
        bpm: song.bpm || 120
      });
    }
  });
  
  socket.on('leave-song', () => {
    if (socket.songRoom) {
      socket.leave(socket.songRoom);
      delete socket.songRoom;
    }
  });
  
  socket.on('transport-control', (data) => {
    const { songId, action, position, bpm } = data;
    const songs = readData(dataFiles.songs);
    const song = songs[songId];
    
    if (song) {
      if (action === 'play') {
        song.isPlaying = true;
        song.currentPosition = position || 0;
      } else if (action === 'pause') {
        song.isPlaying = false;
        song.currentPosition = position || 0;
      } else if (action === 'stop') {
        song.isPlaying = false;
        song.currentPosition = 0;
      } else if (action === 'setPosition') {
        song.currentPosition = position || 0;
      } else if (action === 'setBpm') {
        song.bpm = bpm || 120;
      }
      
      writeData(dataFiles.songs, songs);
      
      socket.to(songId).emit('transport-state', {
        isPlaying: song.isPlaying,
        position: song.currentPosition,
        bpm: song.bpm
      });
    }
  });
  
  socket.on('track-update', (data) => {
    const { songId, trackId, updates } = data;
    socket.to(songId).emit('track-updated', { trackId, updates });
  });
  
  socket.on('recording-started', (data) => {
    const { songId, username } = data;
    socket.to(songId).emit('user-recording', { username });
  });
  
  socket.on('recording-stopped', (data) => {
    const { songId, username } = data;
    socket.to(songId).emit('recording-complete', { username });
  });
  
  socket.on('disconnect', () => {
    console.log('User disconnected:', socket.id);
  });
});

// Serve frontend
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`🎵 TrackStars DAW running on http://localhost:${PORT}`);
});