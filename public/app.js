// Global variables
let socket = null;
let token = null;
let currentUser = null;
let currentSong = null;
let currentAudioContext = null;
let currentBuffers = new Map();
let currentSources = [];
let currentGains = new Map();
let isPlaying = false;
let isRecording = false;
let currentPosition = 0;
let startTime = 0;
let timerInterval = null;
let mediaRecorder = null;
let audioChunks = [];
let mediaStream = null;
let bpm = 120;
let isRefreshing = false;

// API Helper with better error handling
const api = {
    async request(endpoint, options = {}) {
        const headers = { 'Content-Type': 'application/json', ...options.headers };
        if (token) headers['Authorization'] = `Bearer ${token}`;
        
        try {
            const response = await fetch(endpoint, { ...options, headers });
            if (!response.ok) {
                const error = await response.json().catch(() => ({ error: 'Request failed' }));
                throw new Error(error.error || `HTTP ${response.status}`);
            }
            return await response.json();
        } catch (error) {
            console.error(`API Error (${endpoint}):`, error);
            throw error;
        }
    },
    
    async getSongs() { return this.request('/api/songs'); },
    async getSong(id) { return this.request(`/api/songs/${id}`); },
    
    async createSong(data) { 
        return this.request('/api/songs', { method: 'POST', body: JSON.stringify(data) }); 
    },
    
    async uploadTrack(songId, file) {
        const formData = new FormData();
        formData.append('audio', file);
        const response = await fetch(`/api/songs/${songId}/track`, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${token}` },
            body: formData
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({ error: 'Upload failed' }));
            throw new Error(error.error || 'Upload failed');
        }
        return response.json();
    },
    
    async deleteTrack(songId, trackId) {
        return this.request(`/api/songs/${songId}/track/${trackId}`, { method: 'DELETE' });
    },
    
    async voteTrack(songId, trackId, vote) { 
        return this.request(`/api/songs/${songId}/track/${trackId}/vote`, { 
            method: 'POST', 
            body: JSON.stringify({ vote }) 
        });
    },
    
    async addComment(songId, text) { 
        return this.request(`/api/songs/${songId}/comment`, { 
            method: 'POST', 
            body: JSON.stringify({ text }) 
        });
    }
};

// Auth functions
async function register(username, email, password, confirm) {
    if (password !== confirm) throw new Error('Passwords do not match');
    if (password.length < 6) throw new Error('Password must be at least 6 characters');
    
    const response = await fetch('/api/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, email, password })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    
    token = data.token;
    currentUser = data.user;
    localStorage.setItem('token', token);
    localStorage.setItem('user', JSON.stringify(currentUser));
    return true;
}

async function login(username, password) {
    const response = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    
    token = data.token;
    currentUser = data.user;
    localStorage.setItem('token', token);
    localStorage.setItem('user', JSON.stringify(currentUser));
    return true;
}

function logout() {
    if (isPlaying) stopPlayback();
    if (isRecording) stopAudioRecording();
    if (mediaStream) {
        mediaStream.getTracks().forEach(track => track.stop());
        mediaStream = null;
    }
    if (currentAudioContext) {
        currentAudioContext.close();
        currentAudioContext = null;
    }
    token = null;
    currentUser = null;
    localStorage.removeItem('token');
    localStorage.removeItem('user');
    location.reload();
}

// Audio Engine
async function initAudioContext() {
    if (currentAudioContext) return currentAudioContext;
    currentAudioContext = new (window.AudioContext || window.webkitAudioContext)();
    return currentAudioContext;
}

async function loadTrackAudio(audioUrl) {
    const response = await fetch(audioUrl);
    const arrayBuffer = await response.arrayBuffer();
    const audioBuffer = await currentAudioContext.decodeAudioData(arrayBuffer);
    return audioBuffer;
}

async function loadAllTracks() {
    if (!currentSong) return;
    
    currentBuffers.clear();
    
    for (const track of currentSong.tracks) {
        try {
            const buffer = await loadTrackAudio(track.audioUrl);
            currentBuffers.set(track.id, buffer);
        } catch (error) {
            console.error(`Failed to load track ${track.id}:`, error);
        }
    }
}

function scheduleTrack(track, startOffset, scheduledTime = null) {
    if (track.muted) return null;
    
    const buffer = currentBuffers.get(track.id);
    if (!buffer) return null;
    
    const source = currentAudioContext.createBufferSource();
    const gain = currentAudioContext.createGain();
    
    source.buffer = buffer;
    gain.gain.value = track.volume;
    
    source.connect(gain);
    gain.connect(currentAudioContext.destination);
    
    const when = scheduledTime !== null ? scheduledTime : currentAudioContext.currentTime;
    const offset = startOffset % buffer.duration;
    source.start(when, offset);
    
    currentGains.set(track.id, gain);
    currentSources.push(source);
    
    return source;
}

async function startPlayback(recordMode = false) {
    if (!currentSong) return false;
    
    await initAudioContext();
    
    const userHasTrack = currentSong.tracks.some(t => t.username === currentUser.username);
    if (recordMode && userHasTrack) {
        alert('You already have a track in this song! You can only contribute one track per song.');
        return false;
    }
    
    await loadAllTracks();
    
    if (currentAudioContext.state === 'suspended') {
        await currentAudioContext.resume();
    }
    
    isPlaying = true;
    startTime = currentAudioContext.currentTime - currentPosition;
    
    for (const track of currentSong.tracks) {
        if (!track.muted) {
            scheduleTrack(track, currentPosition);
        }
    }
    
    if (recordMode) {
        await startAudioRecording();
    }
    
    updateTransportUI('play');
    
    socket.emit('transport-control', {
        songId: currentSong.id,
        action: 'play',
        position: currentPosition,
        bpm: bpm
    });
    
    startPositionTimer();
    return true;
}

function pausePlayback() {
    if (!isPlaying) return;
    
    isPlaying = false;
    
    if (isRecording) {
        stopAudioRecording();
    }
    
    for (const source of currentSources) {
        try { source.stop(); } catch(e) {}
    }
    currentSources = [];
    currentGains.clear();
    
    currentPosition = currentAudioContext.currentTime - startTime;
    
    updateTransportUI('pause');
    
    socket.emit('transport-control', {
        songId: currentSong.id,
        action: 'pause',
        position: currentPosition,
        bpm: bpm
    });
    
    stopPositionTimer();
}

function stopPlayback() {
    if (isPlaying) {
        if (isRecording) {
            stopAudioRecording();
        }
        pausePlayback();
    }
    currentPosition = 0;
    updatePositionDisplay(0);
    
    socket.emit('transport-control', {
        songId: currentSong.id,
        action: 'stop',
        position: 0,
        bpm: bpm
    });
}

async function startAudioRecording() {
    try {
        if (mediaStream) {
            mediaStream.getTracks().forEach(track => track.stop());
            mediaStream = null;
        }
        
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        mediaStream = stream;
        
        const mimeTypes = ['audio/webm', 'audio/mp4', 'audio/wav'];
        let mimeType = '';
        for (const type of mimeTypes) {
            if (MediaRecorder.isTypeSupported(type)) {
                mimeType = type;
                break;
            }
        }
        
        mediaRecorder = new MediaRecorder(stream, { mimeType });
        audioChunks = [];
        
        mediaRecorder.ondataavailable = (event) => {
            if (event.data && event.data.size > 0) {
                audioChunks.push(event.data);
            }
        };
        
        mediaRecorder.onstop = async () => {
            if (audioChunks.length === 0) {
                document.getElementById('recording-status').innerHTML = '❌ No audio was recorded';
                return;
            }
            
            const audioBlob = new Blob(audioChunks, { type: mimeType || 'audio/webm' });
            const timestamp = Date.now();
            const fileName = `recording-${timestamp}.${mimeType.includes('webm') ? 'webm' : 'mp4'}`;
            const file = new File([audioBlob], fileName, { type: mimeType || 'audio/webm' });
            
            document.getElementById('recording-status').innerHTML = '⏳ Uploading recording...';
            document.getElementById('recording-status').style.color = '#3498db';
            
            try {
                let uploadSuccess = false;
                let retries = 3;
                
                while (!uploadSuccess && retries > 0) {
                    try {
                        await api.uploadTrack(currentSong.id, file);
                        uploadSuccess = true;
                        
                        alert('Recording uploaded successfully! 🎤 Your track has been added to the song.');
                        
                        // Wait a moment for server to process
                        await new Promise(resolve => setTimeout(resolve, 500));
                        
                        // Refresh song data
                        currentSong = await api.getSong(currentSong.id);
                        displayTracks();
                        
                        document.getElementById('recording-status').innerHTML = '✅ Recording saved!';
                        document.getElementById('recording-status').style.color = '#27ae60';
                        document.getElementById('record-btn').disabled = true;
                        document.getElementById('upload-btn').disabled = true;
                        
                        setTimeout(() => {
                            if (document.getElementById('recording-status').innerHTML === '✅ Recording saved!') {
                                document.getElementById('recording-status').innerHTML = '';
                            }
                        }, 3000);
                        
                    } catch (error) {
                        retries--;
                        console.error(`Upload failed, ${retries} retries left:`, error);
                        if (retries === 0) throw error;
                        await new Promise(resolve => setTimeout(resolve, 1000));
                    }
                }
                
            } catch (error) {
                console.error('Upload error:', error);
                document.getElementById('recording-status').innerHTML = '❌ Failed to upload: ' + error.message;
                document.getElementById('recording-status').style.color = '#e74c3c';
            }
            
            if (mediaStream) {
                mediaStream.getTracks().forEach(track => track.stop());
                mediaStream = null;
            }
            audioChunks = [];
        };
        
        mediaRecorder.start(1000);
        isRecording = true;
        
        document.getElementById('record-btn').style.display = 'none';
        document.getElementById('stop-record-btn').style.display = 'inline-block';
        document.getElementById('recording-status').innerHTML = '🔴 RECORDING - Playing all tracks while you record...';
        document.getElementById('recording-status').style.color = '#e74c3c';
        
        socket.emit('recording-started', { songId: currentSong.id, username: currentUser.username });
        
    } catch (error) {
        console.error('Microphone error:', error);
        let errorMsg = 'Could not access microphone. ';
        if (error.name === 'NotAllowedError') {
            errorMsg += 'Please allow microphone access and reload the page.';
        } else if (error.name === 'NotFoundError') {
            errorMsg += 'No microphone found on your system.';
        } else {
            errorMsg += 'Please check your microphone permissions.';
        }
        alert(errorMsg);
        document.getElementById('recording-status').innerHTML = '❌ ' + errorMsg;
        document.getElementById('recording-status').style.color = '#e74c3c';
        
        document.getElementById('record-btn').style.display = 'inline-block';
        document.getElementById('stop-record-btn').style.display = 'none';
        
        if (isPlaying) {
            pausePlayback();
        }
    }
}

function stopAudioRecording() {
    if (mediaRecorder && mediaRecorder.state === 'recording') {
        mediaRecorder.stop();
        isRecording = false;
        
        document.getElementById('record-btn').style.display = 'inline-block';
        document.getElementById('stop-record-btn').style.display = 'none';
        
        socket.emit('recording-stopped', { songId: currentSong.id, username: currentUser.username });
    }
}

async function startRecordingWithPlayback() {
    if (!currentSong) {
        alert('Please select a song first');
        return;
    }
    
    if (isRecording) {
        alert('Already recording! Please stop the current recording first.');
        return;
    }
    
    const userHasTrack = currentSong.tracks.some(t => t.username === currentUser.username);
    if (userHasTrack) {
        alert('You already have a track in this song! Each user can only contribute one track per song.');
        return;
    }
    
    if (isPlaying) {
        stopPlayback();
        await new Promise(resolve => setTimeout(resolve, 200));
    }
    
    currentPosition = 0;
    updatePositionDisplay(0);
    
    await new Promise(resolve => setTimeout(resolve, 100));
    
    await startPlayback(true);
}

function stopRecordingAndPlayback() {
    if (isRecording) {
        stopAudioRecording();
    }
    if (isPlaying) {
        stopPlayback();
    }
}

async function deleteTrack(trackId) {
    if (!currentSong) return;
    
    const track = currentSong.tracks.find(t => t.id === trackId);
    if (!track) return;
    
    if (track.username !== currentUser.username) {
        alert('You can only delete your own tracks!');
        return;
    }
    
    const confirmed = confirm('Are you sure you want to delete your track? This action cannot be undone.');
    if (!confirmed) return;
    
    try {
        await api.deleteTrack(currentSong.id, trackId);
        alert('Your track has been deleted. You can now record a new one!');
        
        // Wait a moment for server to process
        await new Promise(resolve => setTimeout(resolve, 500));
        
        // Refresh song data
        currentSong = await api.getSong(currentSong.id);
        displayTracks();
        
        document.getElementById('record-btn').disabled = false;
        document.getElementById('upload-btn').disabled = false;
        document.getElementById('recording-status').innerHTML = 'Your track was deleted. You can now add a new one!';
        document.getElementById('recording-status').style.color = '#f39c12';
        
        setTimeout(() => {
            if (document.getElementById('recording-status').innerHTML.includes('deleted')) {
                document.getElementById('recording-status').innerHTML = '';
            }
        }, 3000);
        
    } catch (error) {
        console.error('Delete error:', error);
        alert('Error deleting track: ' + error.message);
    }
}

function startPositionTimer() {
    if (timerInterval) clearInterval(timerInterval);
    timerInterval = setInterval(() => {
        if (isPlaying) {
            const position = currentAudioContext.currentTime - startTime;
            updatePositionDisplay(position);
        }
    }, 50);
}

function stopPositionTimer() {
    if (timerInterval) {
        clearInterval(timerInterval);
        timerInterval = null;
    }
}

function updatePositionDisplay(position) {
    const minutes = Math.floor(position / 60);
    const seconds = Math.floor(position % 60);
    const milliseconds = Math.floor((position % 1) * 100);
    document.getElementById('position-display').textContent = 
        `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}:${milliseconds.toString().padStart(2, '0')}`;
}

function updateTransportUI(action) {
    const playBtn = document.getElementById('play-btn');
    if (action === 'play') {
        playBtn.textContent = '⏸ Pause';
        playBtn.className = 'pause-btn';
    } else {
        playBtn.textContent = '▶ Play';
        playBtn.className = 'play-btn';
    }
}

function setBpm(newBpm) {
    if (newBpm < 40) newBpm = 40;
    if (newBpm > 300) newBpm = 300;
    bpm = newBpm;
    socket.emit('transport-control', {
        songId: currentSong.id,
        action: 'setBpm',
        bpm: bpm
    });
}

// UI Functions
async function loadSongs() {
    if (isRefreshing) return;
    
    try {
        const songs = await api.getSongs();
        displaySongList(songs);
    } catch (error) {
        console.error('Error loading songs:', error);
        // Retry after 2 seconds
        setTimeout(() => loadSongs(), 2000);
    }
}

function displaySongList(songs) {
    const container = document.getElementById('song-list');
    if (songs.length === 0) {
        container.innerHTML = '<div style="text-align: center; padding: 20px;">No songs yet. Create the first one!</div>';
        return;
    }
    
    container.innerHTML = songs.map(song => `
        <div class="song-item ${song.isFeatured ? 'featured' : ''}" onclick="selectSong('${song.id}')">
            <div class="song-title">${escapeHtml(song.title)} ${song.isFeatured ? '⭐' : ''}</div>
            <div class="song-creator">by ${escapeHtml(song.creator)}</div>
            <div class="song-stats">
                <span>🎵 ${song.trackCount} tracks</span>
                <span>👍 ${song.upvotes} votes</span>
                <span>🎧 ${song.totalContributors} contributors</span>
            </div>
        </div>
    `).join('');
}

async function selectSong(songId) {
    if (isRefreshing) return;
    
    try {
        isRefreshing = true;
        
        // Clean up any existing playback and recording
        if (isPlaying) stopPlayback();
        if (isRecording) stopAudioRecording();
        if (mediaStream) {
            mediaStream.getTracks().forEach(track => track.stop());
            mediaStream = null;
        }
        
        // Reset audio context for new song
        if (currentAudioContext) {
            await currentAudioContext.close();
            currentAudioContext = null;
        }
        currentBuffers.clear();
        currentSources = [];
        currentGains.clear();
        
        currentSong = await api.getSong(songId);
        
        // Show DAW area
        document.getElementById('daw-area').style.display = 'flex';
        document.getElementById('comments-panel').style.display = 'flex';
        
        // Update UI
        document.getElementById('current-song-title').textContent = currentSong.title;
        document.getElementById('song-creator').textContent = `Created by ${currentSong.creator} • ${currentSong.genre} • ${currentSong.bpm} BPM`;
        document.getElementById('bpm-input').value = currentSong.bpm;
        bpm = currentSong.bpm;
        
        // Join socket room
        socket.emit('join-song', songId);
        
        // Display tracks and comments
        displayTracks();
        displayComments();
        
        // Check if user already contributed
        const userTrack = currentSong.tracks.find(t => t.username === currentUser.username);
        if (userTrack) {
            document.getElementById('record-btn').disabled = true;
            document.getElementById('upload-btn').disabled = true;
            document.getElementById('recording-status').innerHTML = '✅ You have already contributed to this song!';
            document.getElementById('recording-status').style.color = '#27ae60';
        } else {
            document.getElementById('record-btn').disabled = false;
            document.getElementById('upload-btn').disabled = false;
            document.getElementById('recording-status').innerHTML = '';
        }
        
        // Reset playback state
        isPlaying = false;
        currentPosition = 0;
        updatePositionDisplay(0);
        
        // Scroll to DAW area
        document.getElementById('daw-area').scrollIntoView({ behavior: 'smooth' });
        
    } catch (error) {
        console.error('Error loading song:', error);
        alert('Error loading song: ' + error.message);
    } finally {
        isRefreshing = false;
    }
}

function displayTracks() {
    const container = document.getElementById('track-mixer');
    const tracks = currentSong.tracks;
    
    if (tracks.length === 0) {
        container.innerHTML = '<div style="text-align: center; padding: 40px; color: #888;">✨ No tracks yet. Be the first to add your sound! ✨</div>';
        return;
    }
    
    container.innerHTML = tracks.map((track, index) => {
        const isCurrentUserTrack = track.username === currentUser?.username;
        
        return `
            <div class="track ${track.muted ? 'muted' : ''}" id="track-${track.id}">
                <div style="width: 40px; text-align: center; font-size: 20px;">${isCurrentUserTrack ? '⭐' : '🎵'}</div>
                <div class="track-info">
                    <div class="track-name">
                        Track ${index + 1}: ${escapeHtml(track.username)} 
                        ${isCurrentUserTrack ? '<span style="color: #f39c12; font-size: 11px;">(Your Track)</span>' : ''}
                    </div>
                    <div class="track-creator">Added ${new Date(track.uploadedAt).toLocaleDateString()}</div>
                </div>
                <div class="track-controls">
                    <button class="mute-btn" onclick="toggleMute('${track.id}')">${track.muted ? 'Unmute' : 'Mute'}</button>
                    <button class="vote-btn" onclick="voteTrack('${track.id}', 'up')">👍</button>
                    <span class="track-votes">${track.votes || 0}</span>
                    <button class="vote-btn" onclick="voteTrack('${track.id}', 'down')">👎</button>
                    <input type="range" class="volume-slider" min="0" max="1" step="0.01" value="${track.volume || 0.8}" 
                           onchange="adjustVolume('${track.id}', this.value)" style="width: 80px;">
                    ${isCurrentUserTrack ? `
                        <button class="delete-btn" onclick="deleteTrack('${track.id}')">🗑️ Delete</button>
                    ` : ''}
                </div>
            </div>
        `;
    }).join('');
}

function displayComments() {
    const container = document.getElementById('comments-list');
    const comments = currentSong.comments || [];
    
    if (comments.length === 0) {
        container.innerHTML = '<div style="text-align: center; padding: 20px; color: #888;">No comments yet. Start the conversation!</div>';
        return;
    }
    
    container.innerHTML = comments.map(comment => `
        <div class="comment">
            <strong>${escapeHtml(comment.username)}</strong><br>
            ${escapeHtml(comment.text)}<br>
            <small>${new Date(comment.createdAt).toLocaleString()}</small>
        </div>
    `).join('');
}

async function uploadTrack() {
    const fileInput = document.getElementById('audio-file');
    const file = fileInput.files[0];
    
    if (!file) {
        alert('Please select an audio file');
        return;
    }
    
    if (file.size > 50 * 1024 * 1024) {
        alert('File too large! Maximum size is 50MB.');
        return;
    }
    
    if (currentSong.tracks.some(t => t.username === currentUser.username)) {
        alert('You already have a track in this song! Each user can only contribute one track.');
        return;
    }
    
    document.getElementById('recording-status').innerHTML = '⏳ Uploading...';
    document.getElementById('recording-status').style.color = '#3498db';
    
    try {
        let uploadSuccess = false;
        let retries = 3;
        
        while (!uploadSuccess && retries > 0) {
            try {
                await api.uploadTrack(currentSong.id, file);
                uploadSuccess = true;
                
                alert('Track uploaded successfully! 🎵');
                fileInput.value = '';
                
                // Wait a moment for server to process
                await new Promise(resolve => setTimeout(resolve, 500));
                
                // Refresh song data
                currentSong = await api.getSong(currentSong.id);
                displayTracks();
                
                document.getElementById('recording-status').innerHTML = '✅ Upload complete!';
                document.getElementById('recording-status').style.color = '#27ae60';
                document.getElementById('record-btn').disabled = true;
                document.getElementById('upload-btn').disabled = true;
                
                setTimeout(() => {
                    if (document.getElementById('recording-status').innerHTML === '✅ Upload complete!') {
                        document.getElementById('recording-status').innerHTML = '';
                    }
                }, 3000);
                
            } catch (error) {
                retries--;
                console.error(`Upload failed, ${retries} retries left:`, error);
                if (retries === 0) throw error;
                await new Promise(resolve => setTimeout(resolve, 1000));
            }
        }
        
    } catch (error) {
        console.error('Upload error:', error);
        document.getElementById('recording-status').innerHTML = '❌ Upload failed: ' + error.message;
        document.getElementById('recording-status').style.color = '#e74c3c';
        alert('Failed to upload track: ' + error.message);
    }
}

function toggleMute(trackId) {
    const track = currentSong.tracks.find(t => t.id === trackId);
    if (track) {
        track.muted = !track.muted;
        displayTracks();
        
        if (isPlaying) {
            const currentPos = currentPosition;
            pausePlayback();
            currentPosition = currentPos;
            startPlayback(false);
        }
        
        socket.emit('track-update', {
            songId: currentSong.id,
            trackId: trackId,
            updates: { muted: track.muted }
        });
    }
}

function adjustVolume(trackId, volume) {
    const track = currentSong.tracks.find(t => t.id === trackId);
    if (track) {
        track.volume = parseFloat(volume);
        
        const gain = currentGains.get(trackId);
        if (gain) {
            gain.gain.value = track.volume;
        }
        
        socket.emit('track-update', {
            songId: currentSong.id,
            trackId: trackId,
            updates: { volume: track.volume }
        });
    }
}

async function voteTrack(trackId, vote) {
    try {
        const result = await api.voteTrack(currentSong.id, trackId, vote);
        const track = currentSong.tracks.find(t => t.id === trackId);
        if (track) track.votes = result.votes;
        displayTracks();
    } catch (error) {
        console.error('Vote error:', error);
        alert('Error voting: ' + error.message);
    }
}

async function postComment() {
    const text = document.getElementById('comment-text').value;
    if (!text.trim()) return;
    
    try {
        await api.addComment(currentSong.id, text);
        document.getElementById('comment-text').value = '';
        
        // Wait a moment for server to process
        await new Promise(resolve => setTimeout(resolve, 200));
        
        // Refresh comments
        currentSong = await api.getSong(currentSong.id);
        displayComments();
    } catch (error) {
        console.error('Comment error:', error);
        alert('Error posting comment: ' + error.message);
    }
}

async function createSong() {
    const title = document.getElementById('new-song-title').value;
    let bpm = parseInt(document.getElementById('new-song-bpm').value);
    const genre = document.getElementById('new-song-genre').value;
    
    if (!title) {
        alert('Please enter a song title');
        return;
    }
    
    if (isNaN(bpm)) {
        bpm = 120;
    }
    if (bpm < 40) bpm = 40;
    if (bpm > 300) bpm = 300;
    
    try {
        const newSong = await api.createSong({ title, bpm, genre });
        alert('Song created successfully! 🎉');
        document.getElementById('create-modal').style.display = 'none';
        document.getElementById('new-song-title').value = '';
        document.getElementById('new-song-bpm').value = '120';
        
        // Wait a moment for server to process
        await new Promise(resolve => setTimeout(resolve, 500));
        
        // Immediately load the new song
        await selectSong(newSong.id);
        
        // Refresh the song list in the background
        loadSongs();
        
    } catch (error) {
        console.error('Create song error:', error);
        alert('Error creating song: ' + error.message);
    }
}

function backToLibrary() {
    if (isPlaying) stopPlayback();
    if (isRecording) stopAudioRecording();
    if (mediaStream) {
        mediaStream.getTracks().forEach(track => track.stop());
        mediaStream = null;
    }
    
    if (currentAudioContext) {
        currentAudioContext.close();
        currentAudioContext = null;
    }
    currentBuffers.clear();
    currentSources = [];
    currentGains.clear();
    
    document.getElementById('daw-area').style.display = 'none';
    document.getElementById('comments-panel').style.display = 'none';
    
    if (socket && currentSong) {
        socket.emit('leave-song', currentSong.id);
    }
    
    currentSong = null;
    isPlaying = false;
    currentPosition = 0;
    
    loadSongs();
}

function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

// Socket events
function initSocket() {
    socket = io();
    
    socket.on('connect', () => {
        console.log('Socket connected');
    });
    
    socket.on('track-added', async (data) => {
        if (currentSong && currentSong.id === data.songId) {
            // Refresh the song data to ensure consistency
            currentSong = await api.getSong(currentSong.id);
            displayTracks();
        }
    });
    
    socket.on('track-deleted', async (data) => {
        if (currentSong && currentSong.id === data.songId) {
            // Refresh the song data to ensure consistency
            currentSong = await api.getSong(currentSong.id);
            displayTracks();
            
            const statusDiv = document.getElementById('recording-status');
            statusDiv.innerHTML = `🗑️ ${data.username} deleted their track`;
            statusDiv.style.color = '#e74c3c';
            setTimeout(() => {
                if (statusDiv.innerHTML.includes('deleted')) {
                    statusDiv.innerHTML = '';
                }
            }, 3000);
        }
    });
    
    socket.on('track-updated', (data) => {
        if (currentSong) {
            const track = currentSong.tracks.find(t => t.id === data.trackId);
            if (track && data.updates) {
                if (data.updates.muted !== undefined) track.muted = data.updates.muted;
                if (data.updates.volume !== undefined) track.volume = data.updates.volume;
                displayTracks();
            }
        }
    });
    
    socket.on('track-voted', (data) => {
        if (currentSong) {
            const track = currentSong.tracks.find(t => t.id === data.trackId);
            if (track) track.votes = data.votes;
            displayTracks();
        }
    });
    
    socket.on('new-comment', async (comment) => {
        if (currentSong) {
            if (!currentSong.comments) currentSong.comments = [];
            currentSong.comments.push(comment);
            displayComments();
        }
    });
    
    socket.on('transport-state', (state) => {
        if (!currentSong) return;
        
        if (state.isPlaying && !isPlaying) {
            currentPosition = state.position;
            startPlayback(false);
        } else if (!state.isPlaying && isPlaying) {
            pausePlayback();
            currentPosition = state.position;
            updatePositionDisplay(currentPosition);
        } else if (state.position !== undefined) {
            currentPosition = state.position;
            updatePositionDisplay(currentPosition);
        }
        
        if (state.bpm && state.bpm !== bpm) {
            bpm = state.bpm;
            document.getElementById('bpm-input').value = bpm;
        }
    });
    
    socket.on('user-recording', (data) => {
        document.getElementById('recording-status').innerHTML = `🎙️ ${data.username} is recording...`;
        document.getElementById('recording-status').style.color = '#f39c12';
        setTimeout(() => {
            if (document.getElementById('recording-status').innerHTML.includes('recording')) {
                document.getElementById('recording-status').innerHTML = '';
            }
        }, 3000);
    });
}

// Event listeners
function setupEventListeners() {
    document.querySelectorAll('.auth-tab').forEach(tab => {
        tab.addEventListener('click', () => {
            const tabName = tab.dataset.tab;
            document.querySelectorAll('.auth-tab').forEach(t => t.classList.remove('active'));
            document.querySelectorAll('.auth-form').forEach(f => f.classList.remove('active'));
            tab.classList.add('active');
            document.getElementById(`${tabName}-form`).classList.add('active');
        });
    });
    
    document.getElementById('login-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const username = document.getElementById('login-username').value;
        const password = document.getElementById('login-password').value;
        
        try {
            await login(username, password);
            document.getElementById('auth-modal').style.display = 'none';
            document.getElementById('main-app').style.display = 'flex';
            document.getElementById('current-user').textContent = currentUser.username;
            initSocket();
            loadSongs();
        } catch (error) {
            document.getElementById('login-error').textContent = error.message;
        }
    });
    
    document.getElementById('register-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const username = document.getElementById('reg-username').value;
        const email = document.getElementById('reg-email').value;
        const password = document.getElementById('reg-password').value;
        const confirm = document.getElementById('reg-confirm').value;
        
        try {
            await register(username, email, password, confirm);
            document.getElementById('auth-modal').style.display = 'none';
            document.getElementById('main-app').style.display = 'flex';
            document.getElementById('current-user').textContent = currentUser.username;
            initSocket();
            loadSongs();
        } catch (error) {
            document.getElementById('register-error').textContent = error.message;
        }
    });
    
    document.getElementById('logout-btn').addEventListener('click', logout);
    
    document.getElementById('open-create-modal').addEventListener('click', () => {
        document.getElementById('create-modal').style.display = 'flex';
    });
    document.getElementById('confirm-create').addEventListener('click', createSong);
    document.getElementById('cancel-create').addEventListener('click', () => {
        document.getElementById('create-modal').style.display = 'none';
    });
    
    document.getElementById('play-btn').addEventListener('click', () => {
        if (isPlaying) {
            pausePlayback();
        } else {
            startPlayback(false);
        }
    });
    document.getElementById('stop-btn').addEventListener('click', stopPlayback);
    
    const bpmInput = document.getElementById('bpm-input');
    if (bpmInput) {
        bpmInput.addEventListener('change', (e) => {
            let newBpm = parseInt(e.target.value);
            if (isNaN(newBpm)) newBpm = 120;
            if (newBpm < 40) newBpm = 40;
            if (newBpm > 300) newBpm = 300;
            bpmInput.value = newBpm;
            setBpm(newBpm);
        });
    }
    
    document.getElementById('record-btn').addEventListener('click', startRecordingWithPlayback);
    document.getElementById('stop-record-btn').addEventListener('click', stopRecordingAndPlayback);
    
    document.getElementById('upload-btn').addEventListener('click', () => {
        document.getElementById('audio-file').click();
    });
    document.getElementById('audio-file').addEventListener('change', uploadTrack);
    document.getElementById('back-btn').addEventListener('click', backToLibrary);
    document.getElementById('post-comment-btn').addEventListener('click', postComment);
    
    // Close modal when clicking outside
    const modal = document.getElementById('create-modal');
    modal.addEventListener('click', (e) => {
        if (e.target === modal) {
            modal.style.display = 'none';
        }
    });
}

// Initialize
document.addEventListener('DOMContentLoaded', () => {
    const savedToken = localStorage.getItem('token');
    const savedUser = localStorage.getItem('user');
    
    if (savedToken && savedUser) {
        token = savedToken;
        currentUser = JSON.parse(savedUser);
        document.getElementById('auth-modal').style.display = 'none';
        document.getElementById('main-app').style.display = 'flex';
        document.getElementById('current-user').textContent = currentUser.username;
        initSocket();
        loadSongs();
    } else {
        document.getElementById('auth-modal').style.display = 'flex';
        document.getElementById('main-app').style.display = 'none';
    }
    
    setupEventListeners();
});

// Make functions global
window.selectSong = selectSong;
window.toggleMute = toggleMute;
window.adjustVolume = adjustVolume;
window.voteTrack = voteTrack;
window.deleteTrack = deleteTrack;