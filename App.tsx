
import React, { useState, useRef, useCallback, useEffect } from 'react';
import { GoogleGenAI, Modality, LiveSession } from "@google/genai";
import { Mic, MicOff, Play, Pause, RefreshCw, AlertTriangle } from 'lucide-react';
import { encode, createBlob } from './utils/audioUtils';

type Status = 'IDLE' | 'RECORDING_PHRASE' | 'TRANSCRIBING' | 'READY_TO_LISTEN' | 'LISTENING' | 'ERROR';

const App: React.FC = () => {
    const [count, setCount] = useState<number>(0);
    const [targetPhrase, setTargetPhrase] = useState<string>('');
    const [status, setStatus] = useState<Status>('IDLE');
    const [errorMessage, setErrorMessage] = useState<string>('');

    const mediaRecorderRef = useRef<MediaRecorder | null>(null);
    const audioChunksRef = useRef<Blob[]>([]);
    const sessionRef = useRef<LiveSession | null>(null);
    const inputAudioContextRef = useRef<AudioContext | null>(null);
    const scriptProcessorRef = useRef<ScriptProcessorNode | null>(null);
    const mediaStreamSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
    const currentTranscriptionRef = useRef<string>('');
    const [lastDetectionTime, setLastDetectionTime] = useState<number>(0);

    const cleanUpAudioProcessing = useCallback(() => {
        if (scriptProcessorRef.current && mediaStreamSourceRef.current) {
            scriptProcessorRef.current.disconnect();
            mediaStreamSourceRef.current.disconnect();
        }
        if (inputAudioContextRef.current && inputAudioContextRef.current.state !== 'closed') {
            inputAudioContextRef.current.close();
        }
        scriptProcessorRef.current = null;
        mediaStreamSourceRef.current = null;
        inputAudioContextRef.current = null;
    }, []);
    
    const stopListening = useCallback(async () => {
        if (sessionRef.current) {
            await sessionRef.current.close();
            sessionRef.current = null;
        }
        cleanUpAudioProcessing();
        if (mediaRecorderRef.current && mediaRecorderRef.current.stream) {
           mediaRecorderRef.current.stream.getTracks().forEach(track => track.stop());
        }
        setStatus('READY_TO_LISTEN');
    }, [cleanUpAudioProcessing]);

    const handleError = (message: string, error?: any) => {
        console.error(message, error);
        setErrorMessage(message);
        setStatus('ERROR');
        stopListening();
    };

    const handleRecordPhrase = async () => {
        if (status === 'RECORDING_PHRASE') {
            mediaRecorderRef.current?.stop();
            return;
        }

        setStatus('RECORDING_PHRASE');
        setTargetPhrase('');
        setCount(0);
        audioChunksRef.current = [];
        try {
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            mediaRecorderRef.current = new MediaRecorder(stream);
            mediaRecorderRef.current.ondataavailable = (event) => {
                audioChunksRef.current.push(event.data);
            };
            mediaRecorderRef.current.onstop = async () => {
                setStatus('TRANSCRIBING');
                const audioBlob = new Blob(audioChunksRef.current, { type: 'audio/webm' });
                const reader = new FileReader();
                reader.readAsDataURL(audioBlob);
                reader.onloadend = async () => {
                    const base64Audio = (reader.result as string).split(',')[1];
                    
                    try {
                        const ai = new GoogleGenAI({ apiKey: process.env.API_KEY });
                        const response = await ai.models.generateContent({
                            model: 'gemini-2.5-flash',
                            contents: { parts: [
                                {text: "Transcribe this audio clearly and concisely."},
                                { inlineData: { mimeType: 'audio/webm', data: base64Audio } }
                            ]},
                        });
                        const phrase = response.text.trim();
                        if (phrase) {
                            setTargetPhrase(phrase);
                            setStatus('READY_TO_LISTEN');
                        } else {
                            handleError("Could not understand the phrase. Please record again.");
                        }
                    } catch (err) {
                        handleError("Transcription failed.", err);
                    }
                };
                 stream.getTracks().forEach(track => track.stop());
            };
            mediaRecorderRef.current.start();
        } catch (err) {
            handleError("Microphone access denied.", err);
        }
    };
    
    const handleListen = async () => {
        if (status === 'LISTENING') {
            stopListening();
            return;
        }

        if (!targetPhrase) {
            handleError("Please record a target phrase first.");
            return;
        }

        setStatus('LISTENING');
        setErrorMessage('');
        
        try {
            const ai = new GoogleGenAI({ apiKey: process.env.API_KEY });
            const sessionPromise = ai.live.connect({
                model: 'gemini-2.5-flash-native-audio-preview-09-2025',
                callbacks: {
                    onopen: async () => {
                        try {
                            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
                            inputAudioContextRef.current = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 16000 });
                            mediaStreamSourceRef.current = inputAudioContextRef.current.createMediaStreamSource(stream);
                            scriptProcessorRef.current = inputAudioContextRef.current.createScriptProcessor(4096, 1, 1);
                            
                            scriptProcessorRef.current.onaudioprocess = (audioProcessingEvent) => {
                                const inputData = audioProcessingEvent.inputBuffer.getChannelData(0);
                                const pcmBlob = createBlob(inputData);
                                sessionPromise.then((session) => {
                                    session.sendRealtimeInput({ media: pcmBlob });
                                });
                            };
                            mediaStreamSourceRef.current.connect(scriptProcessorRef.current);
                            scriptProcessorRef.current.connect(inputAudioContextRef.current.destination);
                        } catch(err) {
                            handleError("Failed to start audio processing.", err);
                        }
                    },
                    onmessage: (message) => {
                        if (message.serverContent?.inputTranscription) {
                            const text = message.serverContent.inputTranscription.text;
                            currentTranscriptionRef.current += text;
                            
                            const normalizedTranscription = currentTranscriptionRef.current.toLowerCase().replace(/[^a-z0-9\s]/gi, '');
                            const normalizedTarget = targetPhrase.toLowerCase().replace(/[^a-z0-9\s]/gi, '');
                            
                            if (normalizedTranscription.includes(normalizedTarget)) {
                                const now = Date.now();
                                if(now - lastDetectionTime > 1000) { // 1 second debounce
                                    setCount(prev => prev + 1);
                                    setLastDetectionTime(now);
                                    currentTranscriptionRef.current = ''; // Reset buffer after detection
                                }
                            }
                        }

                        if (message.serverContent?.turnComplete) {
                            currentTranscriptionRef.current = ''; // Clear buffer on turn completion
                        }
                    },
                    onerror: (e) => handleError("Live session error.", e),
                    onclose: () => {
                        cleanUpAudioProcessing();
                    },
                },
                config: {
                    inputAudioTranscription: {},
                    responseModalities: [Modality.AUDIO], // required, even if we don't use audio out
                },
            });
            sessionRef.current = await sessionPromise;
        } catch (err) {
            handleError("Failed to connect to Gemini.", err);
        }
    };
    
    const handleReset = () => {
        stopListening();
        setCount(0);
        setTargetPhrase('');
        setStatus('IDLE');
        setErrorMessage('');
    };

    useEffect(() => {
        return () => {
            stopListening();
        };
    }, [stopListening]);

    const getStatusMessage = () => {
        switch (status) {
            case 'IDLE': return "Record a phrase to begin.";
            case 'RECORDING_PHRASE': return "Recording target phrase...";
            case 'TRANSCRIBING': return "Analyzing your phrase...";
            case 'READY_TO_LISTEN': return "Ready. Press Start to begin counting.";
            case 'LISTENING': return "Listening...";
            case 'ERROR': return "An error occurred.";
            default: return "";
        }
    };

    return (
        <div className="min-h-screen bg-gray-900 flex flex-col items-center justify-center p-4 font-sans">
            <div className="w-full max-w-md mx-auto bg-gray-800 rounded-3xl shadow-2xl p-6 md:p-8 space-y-6 transform transition-all duration-500">
                <header className="text-center">
                    <h1 className="text-3xl md:text-4xl font-bold text-teal-400">Audio Tasbeeh</h1>
                    <p className="text-gray-400 mt-2">Recite and it will count for you.</p>
                </header>

                <div className="bg-gray-900 rounded-2xl p-4 text-center">
                    {targetPhrase ? (
                        <>
                            <p className="text-sm text-gray-500 uppercase tracking-wider">Target Phrase</p>
                            <p className="text-lg font-semibold text-teal-300 break-words">"{targetPhrase}"</p>
                        </>
                    ) : (
                        <p className="text-gray-500 h-12 flex items-center justify-center">No phrase recorded</p>
                    )}
                </div>

                <div className="relative flex items-center justify-center">
                    <div className={`absolute w-64 h-64 bg-teal-500 rounded-full blur-3xl opacity-20 ${status === 'LISTENING' ? 'animate-pulse' : ''}`}></div>
                    <div className="relative text-8xl md:text-9xl font-mono font-bold text-white transition-transform duration-200"
                         style={{ textShadow: '0 0 20px rgba(59, 130, 246, 0.5)' }}>
                        {count}
                    </div>
                </div>

                <div className="h-8 text-center">
                    <p className={`transition-opacity duration-300 ${status === 'ERROR' ? 'text-red-400' : 'text-gray-400'}`}>
                        {status === 'ERROR' ? errorMessage : getStatusMessage()}
                    </p>
                </div>

                <div className="grid grid-cols-3 gap-4 pt-4">
                    <ActionButton
                        onClick={handleRecordPhrase}
                        disabled={status === 'LISTENING' || status === 'TRANSCRIBING'}
                        className="bg-blue-600 hover:bg-blue-500"
                    >
                        {status === 'RECORDING_PHRASE' ? <MicOff size={24} /> : <Mic size={24} />}
                        <span className="mt-1 text-xs">{status === 'RECORDING_PHRASE' ? 'Stop' : 'Record'}</span>
                    </ActionButton>
                    
                    <ActionButton
                        onClick={handleListen}
                        disabled={!targetPhrase || status === 'RECORDING_PHRASE' || status === 'TRANSCRIBING'}
                        className="bg-teal-600 hover:bg-teal-500"
                    >
                        {status === 'LISTENING' ? <Pause size={24} /> : <Play size={24} />}
                        <span className="mt-1 text-xs">{status === 'LISTENING' ? 'Stop' : 'Start'}</span>
                    </ActionButton>
                    
                    <ActionButton
                        onClick={handleReset}
                        disabled={status === 'RECORDING_PHRASE' || status === 'TRANSCRIBING'}
                        className="bg-gray-600 hover:bg-gray-500"
                    >
                        <RefreshCw size={24} />
                        <span className="mt-1 text-xs">Reset</span>
                    </ActionButton>
                </div>
                 {status === 'ERROR' && (
                    <div className="flex items-center justify-center bg-red-900/50 text-red-300 p-3 rounded-lg mt-4">
                        <AlertTriangle className="mr-2" size={20} />
                        <span className="text-sm">{errorMessage}</span>
                    </div>
                )}
            </div>
            <footer className="text-center text-gray-600 mt-8 text-sm">
                <p>Powered by Google Gemini</p>
            </footer>
        </div>
    );
};

interface ActionButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
    children: React.ReactNode;
}

const ActionButton: React.FC<ActionButtonProps> = ({ children, className, ...props }) => (
    <button
        {...props}
        className={`flex flex-col items-center justify-center p-3 rounded-xl text-white font-semibold transition-all duration-200 focus:outline-none focus:ring-4 focus:ring-opacity-50 disabled:opacity-50 disabled:cursor-not-allowed transform hover:scale-105 disabled:hover:scale-100 ${className} ${props.disabled ? '' : 'shadow-lg'}`}
    >
        {children}
    </button>
);


export default App;
